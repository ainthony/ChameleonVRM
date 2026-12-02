// Runs before dev/build.
// 1. Copies MediaPipe's WASM runtime out of node_modules so the site is self-hosted.
// 2. Tries to download optional task models. A short timeout keeps Vite from appearing frozen
//    on slow/offline connections; tracking falls back to Google's hosted models at runtime.
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wasmSrc = resolve(root, 'node_modules/@mediapipe/tasks-vision/wasm');
const wasmDst = resolve(root, 'public/mediapipe/wasm');
mkdirSync(wasmDst, { recursive: true });
if (existsSync(wasmSrc)) {
  cpSync(wasmSrc, wasmDst, { recursive: true });
  console.log('[assets] copied MediaPipe wasm ->', wasmDst);
} else {
  console.warn('[assets] MediaPipe WASM package files not found; Vite will still start. Run npm install if tracking fails.');
}

const BASE = 'https://storage.googleapis.com/mediapipe-models';
const models = {
  'face_landmarker.task': `${BASE}/face_landmarker/face_landmarker/float16/1/face_landmarker.task`,
  'pose_landmarker_lite.task': `${BASE}/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task`,
  'hand_landmarker.task': `${BASE}/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task`,
};
const modelDir = resolve(root, 'public/models');
mkdirSync(modelDir, { recursive: true });
const timeoutMs = 12000;
await Promise.all(Object.entries(models).map(async ([file, url]) => {
  const dest = resolve(modelDir, file);
  if (existsSync(dest)) return;
  console.log(`[assets] checking optional ${file} (up to ${timeoutMs / 1000}s)…`);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    writeFileSync(dest, bytes);
    console.log(`[assets] downloaded ${file} (${Math.round(bytes.length / 1024)} KB)`);
  } catch (err) {
    console.warn(`[assets] ${file} skipped (${err.name === 'TimeoutError' ? 'download timed out' : err.message}); Vite will start and tracking can use the hosted copy.`);
  }
}));
