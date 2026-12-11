// The .cvrmpaint project file: a zip with project.json plus one PNG per paint layer (straight alpha), so opening it
// brings back every layer, its name, opacity and visibility, the vector paths and the painter settings, untouched.
// The model is only matched (by SHA-256 of the .vrm, then by name and size). `includeModel` adds the .vrm to the zip.
import { makeZip } from './zip.js';
import { unzip } from './unzip.js';

export const PROJECT_EXT = '.cvrmpaint';

export async function fileHash(file) {
  const d = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const bytes = async (b) => new Uint8Array(await b.arrayBuffer());

/** data = studio.exportProject(): { state, vectors, paint: { key: { layers, images: Blob|null[] } } } */
export async function buildProject({ data, file, includeModel }) {
  const files = {};
  const paint = {};
  let n = 0;
  for (const [key, entry] of Object.entries(data.paint)) {
    const names = [];
    for (const img of entry.images) {
      if (!img) { names.push(null); continue; }
      const path = `layers/${n++}.png`;
      files[path] = await bytes(img);
      names.push(path);
    }
    const maskNames = [];
    for (const img of entry.masks ?? []) {
      if (!img) { maskNames.push(null); continue; }
      const path = `layers/${n++}.png`;
      files[path] = await bytes(img);
      maskNames.push(path);
    }
    paint[key] = { layers: entry.layers, files: names, maskFiles: maskNames, groups: entry.groups };
  }
  const meta = {
    format: 'cvrmpaint',
    version: 1,
    created: new Date().toISOString(),
    model: { name: file.name, size: file.size, sha256: await fileHash(file) },
    modelIncluded: !!includeModel,
    state: data.state,
    vectors: data.vectors,
    paint,
  };
  const out = { 'project.json': new TextEncoder().encode(JSON.stringify(meta)) };
  if (includeModel) out[`model/${file.name}`] = await bytes(file);
  Object.assign(out, files);
  return makeZip(out);
}

/** Read a project (a File/Blob, or an already unzipped Map). Returns { meta, data, modelFile } or throws. */
export async function readProject(source) {
  const entries = source instanceof Map ? source : await unzip(source);
  const raw = entries.get('project.json');
  if (!raw) throw new Error('That file is not a ChameleonVRM paint project.');
  const meta = JSON.parse(new TextDecoder().decode(raw));
  if (meta.format !== 'cvrmpaint') throw new Error('That file is not a ChameleonVRM paint project.');
  const paint = {};
  for (const [key, entry] of Object.entries(meta.paint ?? {})) {
    paint[key] = {
      layers: entry.layers,
      groups: entry.groups,
      masks: (entry.maskFiles ?? []).map((p) => (p && entries.get(p) ? new Blob([entries.get(p)], { type: 'image/png' }) : null)),
      images: entry.files.map((p) => (p && entries.get(p) ? new Blob([entries.get(p)], { type: 'image/png' }) : null)),
    };
  }
  const modelPath = [...entries.keys()].find((k) => k.startsWith('model/') && /\.vrm$/i.test(k));
  const modelFile = modelPath ? new File([entries.get(modelPath)], modelPath.split('/').pop(), { type: 'model/gltf-binary' }) : null;
  return { meta, data: { state: meta.state, vectors: meta.vectors, paint }, modelFile };
}
