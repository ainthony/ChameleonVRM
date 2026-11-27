import { loadFile, saveFile, removeFile } from './storage.js';

/**
 * Saved avatars live in this browser: the .vrm itself in IndexedDB (`avatar:<id>`), a small list
 * (name, size, thumbnail) in localStorage. Example avatars ship with the site in /avatars.
 */
const META = 'chameleon-avatars';
const THUMBS = 'chameleon-example-thumbs';

const readJson = (key, fallback) => {
  try {
    return JSON.parse(localStorage.getItem(key) || '') ?? fallback;
  } catch {
    return fallback;
  }
};
const writeJson = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode / quota: ignore */
  }
};

export const textureSig = (file) => `${file.name}|${file.size}`;
const newId = () => `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const stem = (name) => name.replace(/\.[^.]+$/, '');

// ---------------------------------------------------------------- saved ----
export const listSaved = () => readJson(META, []);

/** Save (or refresh) a .vrm. The same file name + size is kept once. Throws if storage is full. */
export async function saveAvatar(file) {
  const list = listSaved();
  const sig = textureSig(file);
  let entry = list.find((a) => a.sig === sig);
  if (!entry) {
    entry = { id: newId(), name: stem(file.name), file: file.name, size: file.size, sig, thumb: '', savedAt: Date.now() };
    list.unshift(entry);
  }
  await saveFile(`avatar:${entry.id}`, file); // throws on quota errors, before the list is touched
  writeJson(META, list);
  return entry;
}

export const loadSaved = (id) => loadFile(`avatar:${id}`);

export async function deleteSaved(id) {
  await removeFile(`avatar:${id}`).catch(() => {});
  writeJson(META, listSaved().filter((a) => a.id !== id));
}

export function setSavedThumb(id, thumb) {
  const list = listSaved();
  const e = list.find((a) => a.id === id);
  if (!e) return;
  e.thumb = thumb;
  writeJson(META, list);
}

/** v1-v10 kept a single avatar under the key 'vrm'. Move it into the library once. */
export async function migrateLegacy() {
  if (listSaved().length) return null;
  let old;
  try {
    old = await loadFile('vrm');
  } catch {
    return null;
  }
  if (!old) return null;
  try {
    const entry = await saveAvatar(old);
    await removeFile('vrm').catch(() => {});
    return entry;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------- examples ----
/** Examples listed by avatars/manifest.json (generated at build time from public/avatars). */
export async function fetchExamples() {
  try {
    const res = await fetch('avatars/manifest.json', { cache: 'no-cache' });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.avatars) ? data.avatars : [];
  } catch {
    return [];
  }
}

export async function fetchPropLibrary() {
  try {
    const res = await fetch('props/manifest.json', { cache: 'no-cache' });
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.props) ? data.props : [];
  } catch {
    return [];
  }
}

export async function fetchPropFile(item) {
  const res = await fetch(`props/${encodeURI(item.file)}`);
  if (!res.ok) throw new Error(`Couldn't load the prop (HTTP ${res.status}).`);
  return new File([await res.blob()], item.file.split('/').pop());
}

export async function fetchExampleFile(ex) {
  const res = await fetch(`avatars/${encodeURI(ex.file)}`);
  if (!res.ok) throw new Error(`Couldn't download the example (HTTP ${res.status}).`);
  return new File([await res.blob()], ex.file.split('/').pop(), { type: 'model/gltf-binary' });
}

/** Files referenced by a preset (images, gifs, videos) are fetched from the same folder. */
export async function fetchExampleAsset(path) {
  const res = await fetch(`avatars/${encodeURI(path)}`);
  if (!res.ok) throw new Error(`Missing preset file ${path}`);
  return new File([await res.blob()], path.split('/').pop());
}

export async function fetchPreset(ex) {
  if (!ex.preset) return null;
  try {
    const res = await fetch(`avatars/${encodeURI(ex.preset)}`);
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export const exampleThumb = (ex) => ex.thumb ? `avatars/${encodeURI(ex.thumb)}` : readJson(THUMBS, {})[ex.file] || '';
export function setExampleThumb(ex, dataUrl) {
  const all = readJson(THUMBS, {});
  all[ex.file] = dataUrl;
  writeJson(THUMBS, all);
}
