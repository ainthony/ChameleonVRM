import { blendIndex } from './studio/paint/blend.ts';
import * as THREE from 'three';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';
import { parseGlb, buildGlb, BinWriter, mergeGltf } from './glb.js';
import { bakeImage, bakeLayered, canvasPng, hslActive, recolorLinear } from './recolor.js';
import { MAX_LAYERS } from './flatMaterial.js';
import { colorizeColor, recolorColor, tintActive, tintHs } from './textures.js';

/**
 * Export the current avatar as a .vrm that already contains the texture replacements and the props.
 *
 * The original file is edited rather than rebuilt, so all VRM data (expressions, spring bones, licence, MToon
 * settings) stays exactly as it was. What gets baked in:
 *   - replaced textures (an animated GIF / video becomes the frame showing right now)
 *   - each texture's recolour (hue / saturation / lightness), opacity, and hidden parts
 *   - every visible prop, parented to its bone (images and 3D models, recoloured, with their opacity)
 * Effect layers set to "UV" are flattened into the texture; screen-space layers and the Lighting settings are not baked.
 * options: { textures: { [groupKey]: { name, replace, recolour, colorize, opacity, hidden, layers: [ids] } }, props: bool, maxSize } -
 * anything left out is kept.
 */
export async function exportVrm({ file, vrm, textures, props, options = {}, onStatus = () => {} }) {
  const { json, bin } = parseGlb(await file.arrayBuffer());
  const writer = new BinWriter(json, bin);
  const notes = [];
  const isVrm0 = !!json.extensions?.VRM && !json.extensions?.VRMC_vrm;

  onStatus('Baking textures…');
  await bakeTextures({ json, writer, textures, isVrm0, notes, options });

  const items = options.props?.items ?? {};
  const propGroups = (p) => textures.groups.filter((g) => g.prop === p);
  // a prop whose only texture is hidden is left out; a model prop just loses its hidden parts
  const placed = options.props === false ? [] : props.props.filter((p) => p.visible && p.opacity > 0 && items[p.id]?.include !== false && !(propGroups(p).length && propGroups(p).every((g) => g.hidden)));
  if (placed.length) {
    onStatus('Adding props…');
    await addProps({ json, writer, vrm, props, textures, placed, notes, names: Object.fromEntries(placed.map((p) => [p.id, items[p.id]?.name || propDefaultName(p)])) });
  }

  const out = buildGlb(json, writer.finish());
  return { blob: new Blob([out], { type: 'model/gltf-binary' }), notes };
}

// ------------------------------------------------------------------ textures ----
/** What can be baked for a group: the options the Export panel offers, and the defaults (everything on). */
export function editsOf(g) {
  const on = g.layers.filter((l) => l.on && l.layer).slice(0, MAX_LAYERS);
  return {
    replace: !!g.replace,
    recolour: hslActive(g.hsl),
    colorize: tintActive(g.tint),
    opacity: g.opacity < 1 || (!!g.replace && g.replaceOpacity < 1),
    hidden: g.hidden,
    paint: !!g.paintCanvas && g.paintVisible !== false,
    layers: on.filter((l) => l.mode === 'uv'),
    screenLayers: on.filter((l) => l.mode !== 'uv'),
  };
}
export const isEdited = (g) => {
  const e = editsOf(g);
  return e.replace || e.recolour || e.colorize || e.opacity || e.hidden || e.paint || e.layers.length > 0 || e.screenLayers.length > 0;
};
/** Everything kept: { replace, recolour, opacity, hidden, layers: [layer ids] } */
export const defaultKeep = (g) => {
  const e = editsOf(g);
  return { replace: true, recolour: true, colorize: true, opacity: true, hidden: true, paint: true, layers: e.layers.map((l) => l.id) };
};

/**
 * Hidden textures: drop the primitives that use them. A mesh left with nothing is detached from its nodes, and the
 * expression binds / first-person annotations that pointed at it are dropped too (a VRM 1.0 bind names a node, and a
 * node with no mesh makes three-vrm's expression loader throw; a VRM 0.x bind names the mesh, which would only warn).
 */
function removeHidden(json, hidden) {
  if (!hidden.size) return;
  const dead = new Set();
  (json.meshes ?? []).forEach((mesh, i) => {
    const kept = mesh.primitives.filter((p) => !hidden.has(p.material));
    if (kept.length === mesh.primitives.length) return;
    if (kept.length) mesh.primitives = kept;
    else dead.add(i);
  });
  if (!dead.size) return;
  const deadNodes = new Set();
  (json.nodes ?? []).forEach((node, i) => {
    if (node.mesh !== undefined && dead.has(node.mesh)) {
      deadNodes.add(i);
      delete node.mesh;
      delete node.skin;
      delete node.weights;
    }
  });
  const v1 = json.extensions?.VRMC_vrm;
  if (v1) {
    const ex = v1.expressions ?? {};
    for (const e of [...Object.values(ex.preset ?? {}), ...Object.values(ex.custom ?? {})]) {
      if (e?.morphTargetBinds) e.morphTargetBinds = e.morphTargetBinds.filter((b) => !deadNodes.has(b.node));
    }
    if (v1.firstPerson?.meshAnnotations) v1.firstPerson.meshAnnotations = v1.firstPerson.meshAnnotations.filter((a) => !deadNodes.has(a.node));
  }
  const v0 = json.extensions?.VRM;
  if (v0) {
    for (const g of v0.blendShapeMaster?.blendShapeGroups ?? []) {
      if (g.binds) g.binds = g.binds.filter((b) => !dead.has(b.mesh));
    }
    if (v0.firstPerson?.meshAnnotations) v0.firstPerson.meshAnnotations = v0.firstPerson.meshAnnotations.filter((a) => !dead.has(a.mesh));
  }
}

async function bakeTextures({ json, writer, textures, isVrm0, notes, options }) {
  json.images ??= [];
  json.textures ??= [];
  json.materials ??= [];
  const vrm0Props = isVrm0 ? json.extensions.VRM.materialProperties ?? [] : [];
  const maxSize = options.maxSize ?? 4096;
  const hiddenMats = new Set();
  let screenLayers = 0;

  for (const g of textures.groups) {
    const e = editsOf(g);
    screenLayers += e.screenLayers.length;
    const keep = options.textures?.[g.key] ?? defaultKeep(g);
    const mats = [...new Set(g.materials.map((m) => m.userData.gltfMaterial).filter((i) => i !== undefined))];
    if (!mats.length) continue;

    if (g.hidden && keep.hidden) {
      mats.forEach((m) => hiddenMats.add(m));
      continue;
    }

    const replaced = !!g.replace && !!keep.replace;
    const hsl = keep.recolour ? g.hsl : null;
    const recolour = hslActive(hsl);
    const layers = e.layers.filter((l) => keep.layers?.includes(l.id));
    const alpha = (keep.opacity ? g.opacity : 1) * (replaced ? g.replaceOpacity : 1);
    const colourOnly = !g.map && !replaced;
    const tintOn = tintActive(g.tint) && keep.colorize !== false;
    const tint = tintOn ? { h: tintHs(g.tint)[0], s: tintHs(g.tint)[1], amount: g.tint.amount } : null;

    const paintOn = e.paint && keep.paint !== false;

    // --- the image ---
    let textureIndex = g.map?.userData.gltfTexture;
    const base = replaced ? g.replace.texture.image : g.map?.image;
    if ((base && (replaced || recolour || tint)) || layers.length || paintOn) {
      const canvas = layers.length || paintOn
        ? bakeLayered({
            base,
            hsl: colourOnly ? null : hsl,
            tint: colourOnly ? null : tint,
            max: maxSize,
            paint: paintOn ? g.paintCanvas : null,
            layers: layers.map((l) => ({ image: l.layer.texture.image, mask: l.mask?.texture.image, opacity: l.opacity, blend: blendIndex(l.blend) })),
          })
        : bakeImage(base, hsl, maxSize, tint);
      const png = await canvasPng(canvas);
      json.images.push({ bufferView: writer.addView(png), mimeType: 'image/png', name: keep.name || `${g.label} (ChameleonVRM)` });
      const image = json.images.length - 1;
      if (textureIndex !== undefined) {
        const t = json.textures[textureIndex];
        t.source = image;
        if (keep.name) t.name = keep.name;
        delete t.extensions; // e.g. a WebP source would otherwise win over the new image
      } else {
        json.textures.push({ source: image, ...(keep.name ? { name: keep.name } : {}) });
        textureIndex = json.textures.length - 1;
        for (const mi of mats) {
          const m = json.materials[mi];
          m.pbrMetallicRoughness ??= {};
          m.pbrMetallicRoughness.baseColorTexture = { index: textureIndex };
          if (!colourOnly) {
            const f = (m.pbrMetallicRoughness.baseColorFactor ??= [1, 1, 1, 1]);
            f[0] = f[1] = f[2] = 1;
          }
          const vp = vrm0Props[mi];
          if (vp) {
            (vp.textureProperties ??= {})._MainTex = textureIndex;
            if (!colourOnly && vp.vectorProperties?._Color) vp.vectorProperties._Color.splice(0, 3, 1, 1, 1);
          }
        }
      }
    }

    for (const mi of mats) {
      const m = json.materials[mi];
      const pbr = (m.pbrMetallicRoughness ??= {});
      const f = (pbr.baseColorFactor ??= [1, 1, 1, 1]);
      // colour-only materials: shift the colour itself
      if ((recolour || (tintOn && colourOnly)) && !g.map && !replaced) {
        const c = new THREE.Color().setRGB(f[0], f[1], f[2], THREE.LinearSRGBColorSpace);
        const grade = (x) => {
          if (recolour) recolorColor(x, hsl);
          if (tintOn) colorizeColor(x, g.tint);
        };
        grade(c);
        f[0] = c.r;
        f[1] = c.g;
        f[2] = c.b;
        const vp = vrm0Props[mi]?.vectorProperties?._Color;
        if (vp) vp.splice(0, 3, c.r, c.g, c.b);
        const mt = m.extensions?.VRMC_materials_mtoon;
        if (mt?.shadeColorFactor) {
          const s = new THREE.Color().setRGB(...mt.shadeColorFactor, THREE.LinearSRGBColorSpace);
          grade(s);
          mt.shadeColorFactor = [s.r, s.g, s.b];
        }
      }
      if (alpha < 1) {
        f[3] *= alpha;
        m.alphaMode = 'BLEND';
        if (vrm0Props[mi]) {
          vrm0Props[mi].floatProperties = { ...vrm0Props[mi].floatProperties, _BlendMode: 2 };
          vrm0Props[mi].vectorProperties?._Color?.splice(3, 1, f[3]);
        }
      } else if (replaced && (m.alphaMode ?? 'OPAQUE') === 'OPAQUE') {
        // The app cuts a replacement's transparent pixels out of the model; do the same.
        m.alphaMode = 'MASK';
        m.alphaCutoff = 0.5;
        if (vrm0Props[mi]) vrm0Props[mi].floatProperties = { ...vrm0Props[mi].floatProperties, _BlendMode: 1, _Cutoff: 0.5 };
      }
    }
  }
  removeHidden(json, hiddenMats);
  if (screenLayers) notes.push(`${screenLayers} Chowder layer${screenLayers > 1 ? 's' : ''} can't be baked (drawn in window coordinates)`);
}

// --------------------------------------------------------------------- props ----
/** What a prop is called in the file unless renamed: its texture's name (3D models), otherwise its file name. */
export function propDefaultName(p) {
  const strip = (s) => (s ?? '').replace(/\.[^.]+$/, '');
  if (p.model) {
    let found = '';
    p.media?.root?.traverse((o) => {
      if (found || !o.isMesh) return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        const t = m?.userData?.srcMap;
        const n = strip(t?.name || t?.image?.name);
        if (n) return void (found = n);
      }
    });
    if (found) return found;
  }
  return strip(p.media?.name) || p.name || 'prop';
}

async function addProps({ json, writer, vrm, props, textures, placed, notes, names = {} }) {
  // Pose everything at rest so a prop is stored relative to its bone's rest pose, which is what a .vrm holds.
  const saved = [];
  vrm.humanoid?.normalizedHumanBonesRoot?.traverse((n) => saved.push([n, n.position.clone(), n.quaternion.clone()]));
  vrm.humanoid?.resetNormalizedPose?.();
  vrm.humanoid?.update?.();
  vrm.springBoneManager?.reset?.();
  vrm.scene.updateWorldMatrix(true, true);

  const scene = new THREE.Scene();
  const parents = [];
  const owned = [];
  try {
    for (const p of placed) {
      const bone = props.rawNode(p);
      const nodeIndex = bone?.userData.gltfNode;
      if (nodeIndex === undefined) {
        notes.push(`"${p.name}" skipped (its bone isn't in the file)`);
        continue;
      }
      p.mesh.updateWorldMatrix(true, true);
      const local = new THREE.Matrix4().copy(bone.matrixWorld).invert().multiply(p.mesh.matrixWorld);

      const root = new THREE.Group();
      root.name = names[p.id] || p.name;
      const node = p.model ? exportModel(p, owned, names[p.id] || p.name, textures) : exportPlane(p, owned, names[p.id] || p.name, textures);
      root.add(node);
      scene.add(root);
      parents.push({ nodeIndex, local });
    }
  } finally {
    for (const [n, pos, q] of saved) {
      n.position.copy(pos);
      n.quaternion.copy(q);
    }
    vrm.scene.updateWorldMatrix(true, true);
  }
  if (!parents.length) return;

  const glb = await new Promise((resolve, reject) =>
    new GLTFExporter().parse(scene, resolve, reject, { binary: true, onlyVisible: false, includeCustomExtensions: false })
  );
  owned.forEach((o) => o.dispose?.());
  const { json: pj, bin: pbin } = parseGlb(glb);
  const { rootNodes } = mergeGltf(json, writer, pj, pbin);
  rootNodes.forEach((ri, i) => {
    const n = json.nodes[ri];
    delete n.translation;
    delete n.rotation;
    delete n.scale;
    n.matrix = parents[i].local.toArray();
    n.name = n.name || 'prop';
    const bone = json.nodes[parents[i].nodeIndex];
    (bone.children ??= []).push(ri);
  });
}

/** Unlit material for the exported file: the recolour is baked into the texture / colour. */
function exportMaterial({ name, map, color = 0xffffff, hsl, opacity, side, transparent, alphaTest = 0, vertexColors = false }, owned) {
  const c = new THREE.Color(color);
  if (hslActive(hsl)) {
    const [r, g, b] = recolorLinear([c.r, c.g, c.b], hsl);
    c.setRGB(r, g, b, THREE.LinearSRGBColorSpace);
  }
  const m = new THREE.MeshBasicMaterial({ name, map, color: c, side, transparent: transparent || opacity < 1, opacity, alphaTest, vertexColors });
  owned.push(m);
  return m;
}

function bakedTexture(image, hsl, owned, name) {
  return canvasTexture(bakeImage(image, hsl), owned, name);
}

function canvasTexture(canvas, owned, name) {
  const t = new THREE.CanvasTexture(canvas);
  if (name) t.name = name;
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = false; // the same convention the app uses, so the pixels land the same way up
  owned.push(t);
  return t;
}

/** What a prop texture looks like with all its edits (replace, recolour, colorize, uv effect layers, paint) baked in. */
function propEdits(g) {
  if (!g) return null;
  const e = editsOf(g);
  return {
    replaced: !!g.replace,
    hsl: hslActive(g.hsl) ? g.hsl : null,
    tint: tintActive(g.tint) ? { h: tintHs(g.tint)[0], s: tintHs(g.tint)[1], amount: g.tint.amount } : null,
    layers: e.layers,
    paint: e.paint ? g.paintCanvas : null,
    alpha: g.opacity * (g.replace ? g.replaceOpacity : 1),
    base: g.replace ? g.replace.texture.image : g.map?.image,
  };
}
const propChanged = (e) => !!e && (e.replaced || e.hsl || e.tint || e.layers.length || e.paint);

function propTextureOf(e, image, owned, name) {
  const base = e?.base ?? image;
  if (!base) return null;
  const canvas = e && (e.layers.length || e.paint)
    ? bakeLayered({ base, hsl: e.hsl, tint: e.tint, max: 4096, paint: e.paint, layers: e.layers.map((l) => ({ image: l.layer.texture.image, mask: l.mask?.texture.image, opacity: l.opacity, blend: blendIndex(l.blend) })) })
    : bakeImage(base, e?.hsl ?? null, 4096, e?.tint ?? null);
  return canvasTexture(canvas, owned, name);
}

function exportPlane(p, owned, name, textures) {
  const e = propEdits(textures?.groups.find((g) => g.prop === p));
  const mat = exportMaterial(
    {
      name,
      map: propTextureOf(e, p.media.texture.image, owned, name),
      hsl: null,
      opacity: p.opacity * (e?.alpha ?? 1),
      side: p.double ? THREE.DoubleSide : THREE.FrontSide,
      transparent: true,
      alphaTest: 0.01,
    },
    owned
  );
  const geo = new THREE.PlaneGeometry(1, 1);
  owned.push(geo);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = `${p.name} plane`;
  return mesh;
}

function exportModel(p, owned, name, textures) {
  const copy = cloneSkinned(p.media.root.children[0]); // the centred, unit-size model (the prop's own size/rotation go on the node)
  const swapped = new Map();
  const groupOf = (src) => textures?.groups.find((g) => g.prop === p && g.materials[0] === src);
  const hiddenMeshes = [];
  copy.traverse((o) => {
    if (!o.isMesh) return;
    const list = Array.isArray(o.material) ? o.material : [o.material];
    if (list.length && list.every((src) => groupOf(src)?.hidden)) {
      hiddenMeshes.push(o);
      return;
    }
    const out = list.map((src) => {
      if (!swapped.has(src)) {
        const base = src.userData.base ?? { opacity: 1, transparent: false, side: THREE.FrontSide };
        const srcMap = src.userData.srcMap;
        const g = groupOf(src);
        const e = propEdits(g);
        const hasMap = !!(srcMap || e?.replaced);
        const colour = new THREE.Color(src.color);
        if (!hasMap && e?.tint) colorizeColor(colour, g.tint);
        swapped.set(
          src,
          exportMaterial(
            {
              name: src.name || name,
              map: hasMap ? (propChanged(e) ? propTextureOf(e, srcMap?.image, owned, srcMap?.name || name) : srcMap) : null,
              color: hasMap ? 0xffffff : colour,
              hsl: hasMap ? null : e?.hsl ?? null,
              opacity: p.opacity * base.opacity * (e?.alpha ?? 1),
              side: p.double ? THREE.DoubleSide : base.side,
              transparent: base.transparent,
              alphaTest: src.alphaTest,
              vertexColors: src.vertexColors,
            },
            owned
          )
        );
      }
      return swapped.get(src);
    });
    o.material = Array.isArray(o.material) ? out : out[0];
  });
  for (const o of hiddenMeshes) o.removeFromParent();
  return copy;
}
