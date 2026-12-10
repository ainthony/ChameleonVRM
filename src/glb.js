/** Minimal GLB reading / writing and merging, enough to add props and swap textures in a .vrm without touching the rest. */
const MAGIC = 0x46546c67;
const JSON_CHUNK = 0x4e4f534a;
const BIN_CHUNK = 0x004e4942;
const pad4 = (n) => (n + 3) & ~3;

export function parseGlb(buffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 20 || view.getUint32(0, true) !== MAGIC) throw new Error('This is not a .glb / .vrm file.');
  let json = null;
  let bin = new Uint8Array(0);
  for (let o = 12; o + 8 <= view.byteLength; ) {
    const len = view.getUint32(o, true);
    const type = view.getUint32(o + 4, true);
    if (o + 8 + len > view.byteLength) throw new Error('This file is cut short (it may not have finished downloading).');
    const data = new Uint8Array(buffer, o + 8, len);
    if (type === JSON_CHUNK) json = JSON.parse(new TextDecoder().decode(data));
    else if (type === BIN_CHUNK && !bin.length) bin = data;
    o += 8 + len;
  }
  if (!json) throw new Error('This file has no model data.');
  return { json, bin };
}

export function buildGlb(json, bin) {
  const j = new TextEncoder().encode(JSON.stringify(json));
  const jLen = pad4(j.length);
  const bLen = pad4(bin.length);
  const total = 12 + 8 + jLen + (bLen ? 8 + bLen : 0);
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint32(0, MAGIC, true);
  v.setUint32(4, 2, true);
  v.setUint32(8, total, true);
  v.setUint32(12, jLen, true);
  v.setUint32(16, JSON_CHUNK, true);
  out.set(j, 20);
  out.fill(0x20, 20 + j.length, 20 + jLen); // JSON pads with spaces
  if (bLen) {
    const o = 20 + jLen;
    v.setUint32(o, bLen, true);
    v.setUint32(o + 4, BIN_CHUNK, true);
    out.set(bin, o + 8);
  }
  return out;
}

/** Grows the file's binary buffer: adds byte ranges as new buffer views. */
export class BinWriter {
  constructor(json, bin) {
    this.json = json;
    this.parts = [bin];
    this.length = bin.length;
    json.bufferViews ??= [];
    json.buffers ??= [{ byteLength: 0 }];
  }
  /** Append bytes (4-byte aligned). Returns the byte offset they start at. */
  append(bytes) {
    const gap = pad4(this.length) - this.length;
    if (gap) this.parts.push(new Uint8Array(gap));
    const offset = this.length + gap;
    this.parts.push(bytes);
    this.length = offset + bytes.length;
    return offset;
  }
  addView(bytes) {
    const byteOffset = this.append(bytes);
    this.json.bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.length });
    return this.json.bufferViews.length - 1;
  }
  finish() {
    const out = new Uint8Array(pad4(this.length));
    let o = 0;
    for (const p of this.parts) {
      out.set(p, o);
      o += p.length;
    }
    this.json.buffers[0].byteLength = out.length;
    delete this.json.buffers[0].uri;
    return out;
  }
}

const TEXTURE_REF_KEYS = ['baseColorTexture', 'metallicRoughnessTexture', 'normalTexture', 'occlusionTexture', 'emissiveTexture'];

/**
 * Copy everything a small glTF (made by GLTFExporter) holds into `dst` and return where its nodes landed.
 * Animations, cameras and scenes are left behind: props are static.
 */
export function mergeGltf(dst, writer, src, srcBin) {
  const base = {};
  for (const k of ['accessors', 'bufferViews', 'images', 'samplers', 'textures', 'materials', 'meshes', 'skins', 'nodes']) {
    dst[k] ??= [];
    base[k] = dst[k].length;
  }
  const binOffset = writer.append(srcBin);
  const add = (n, k) => (n === undefined ? n : n + base[k]);

  for (const v of src.bufferViews ?? []) dst.bufferViews.push({ ...v, buffer: 0, byteOffset: (v.byteOffset ?? 0) + binOffset });
  for (const a of src.accessors ?? []) {
    const c = structuredClone(a);
    c.bufferView = add(c.bufferView, 'bufferViews');
    if (c.sparse) {
      c.sparse.indices.bufferView = add(c.sparse.indices.bufferView, 'bufferViews');
      c.sparse.values.bufferView = add(c.sparse.values.bufferView, 'bufferViews');
    }
    dst.accessors.push(c);
  }
  for (const i of src.images ?? []) dst.images.push({ ...i, bufferView: add(i.bufferView, 'bufferViews') });
  dst.samplers.push(...structuredClone(src.samplers ?? []));
  for (const t of src.textures ?? []) {
    const c = { ...t, source: add(t.source, 'images'), sampler: add(t.sampler, 'samplers') };
    if (c.extensions) delete c.extensions; // the exporter only writes plain PNG/JPEG textures here
    dst.textures.push(c);
  }
  for (const m of src.materials ?? []) {
    const c = structuredClone(m);
    for (const k of TEXTURE_REF_KEYS) {
      if (c.pbrMetallicRoughness?.[k]) c.pbrMetallicRoughness[k].index = add(c.pbrMetallicRoughness[k].index, 'textures');
      if (c[k]) c[k].index = add(c[k].index, 'textures');
    }
    dst.materials.push(c);
  }
  for (const m of src.meshes ?? []) {
    const c = structuredClone(m);
    for (const p of c.primitives) {
      for (const k of Object.keys(p.attributes)) p.attributes[k] = add(p.attributes[k], 'accessors');
      p.indices = add(p.indices, 'accessors');
      p.material = add(p.material, 'materials');
      for (const t of p.targets ?? []) for (const k of Object.keys(t)) t[k] = add(t[k], 'accessors');
    }
    dst.meshes.push(c);
  }
  for (const s of src.skins ?? []) {
    const c = structuredClone(s);
    c.joints = c.joints.map((n) => add(n, 'nodes'));
    c.skeleton = add(c.skeleton, 'nodes');
    c.inverseBindMatrices = add(c.inverseBindMatrices, 'accessors');
    dst.skins.push(c);
  }
  for (const n of src.nodes ?? []) {
    const c = structuredClone(n);
    c.children = c.children?.map((x) => add(x, 'nodes'));
    c.mesh = add(c.mesh, 'meshes');
    c.skin = add(c.skin, 'skins');
    delete c.camera;
    dst.nodes.push(c);
  }
  for (const k of ['extensionsUsed', 'extensionsRequired']) {
    if (src[k]?.length) dst[k] = [...new Set([...(dst[k] ?? []), ...src[k]])];
  }
  return { nodeOffset: base.nodes, rootNodes: (src.scenes?.[src.scene ?? 0]?.nodes ?? []).map((n) => n + base.nodes) };
}
