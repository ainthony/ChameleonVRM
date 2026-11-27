import { get, set, del } from 'idb-keyval';

// Everything stays on-device (IndexedDB), like the original app.
export const saveFile = (key, file) => set(key, file);
export const loadFile = (key) => get(key);
export const removeFile = (key) => del(key);

export function loadPrefs(defaults) {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem('chameleon-prefs') || '{}') };
  } catch {
    return { ...defaults };
  }
}
export function savePrefs(prefs) {
  try {
    localStorage.setItem('chameleon-prefs', JSON.stringify(prefs));
  } catch {
    /* private mode: ignore */
  }
}

// The app was called something else before; carry saved settings, avatars and texture choices over once.
try {
  for (const key of Object.keys(localStorage)) {
    if (!key.startsWith('kfl-')) continue;
    const next = `chameleon-${key.slice(4)}`;
    if (localStorage.getItem(next) === null) localStorage.setItem(next, localStorage.getItem(key));
    localStorage.removeItem(key);
  }
} catch {
  /* storage unavailable: nothing to carry over */
}
