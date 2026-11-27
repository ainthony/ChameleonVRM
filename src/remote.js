/** Download a file from a link. Works for links whose server allows other websites to read them (CORS). */
const MAX_BYTES = 300e6;

export function normalizeUrl(raw) {
  let s = String(raw ?? '').trim();
  if (!s) throw new Error('Paste a link first.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error("That doesn't look like a valid link.");
  }
  if (u.protocol === 'http:' && location.protocol === 'https:') u.protocol = 'https:'; // blocked as mixed content otherwise
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) links work.');
  // A GitHub page link -> the raw file behind it.
  if (u.hostname === 'github.com') {
    const m = u.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/);
    if (m) return `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
  }
  return u.href;
}

export async function fetchRemote(raw, { fallbackExt = '', onProgress } = {}) {
  const url = normalizeUrl(raw);
  let res;
  try {
    res = await fetch(url, { mode: 'cors', credentials: 'omit' });
  } catch {
    throw new Error(
      "Couldn't download that link. The site probably doesn't allow other websites to read its files (or you're offline). Download the file and upload it instead, or use a host that allows it (GitHub raw links do)."
    );
  }
  if (!res.ok) throw new Error(`Download failed (HTTP ${res.status}).`);
  const len = +res.headers.get('content-length') || 0;
  if (len > MAX_BYTES) throw new Error('That file is too large (over 300 MB).');
  const chunks = [];
  let got = 0;
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (got > MAX_BYTES) throw new Error('That file is too large (over 300 MB).');
      onProgress?.(len ? got / len : 0, got);
    }
  } else {
    chunks.push(new Uint8Array(await res.arrayBuffer()));
  }
  let name = '';
  try {
    name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() ?? '');
  } catch {
    /* keep empty */
  }
  name = name.replace(/[\\/:*?"<>|]+/g, '_') || 'download';
  if (fallbackExt && !/\.[a-z0-9]{2,5}$/i.test(name)) name += fallbackExt;
  return new File(chunks, name, { type: res.headers.get('content-type')?.split(';')[0] || '' });
}
