// Language support.
//
// The interface text is written in English in the code. Each other language is a file in this folder
// (ja.js, es.js, zh.js...) that maps the English text to its translation:
//
//   export default { 'Settings': '設定', 'Loading {0}…': '{0} を読み込み中…' };
//
// A small translator watches the page and swaps any text (and title / placeholder / aria-label tooltips)
// that has an entry, so new screens and messages work without calling anything. Text with no entry stays
// English. {0}, {1}... in an entry stand for changing parts (names, numbers). To add a language, add a file,
// list it in LANGS below, and run `npm run i18n:check` to see what is still missing.

export const LANGS = [
  { code: 'en', name: 'English' },
  { code: 'ja', name: '日本語', load: () => import('./ja.js') },
  { code: 'es', name: 'Español', load: () => import('./es.js') },
  { code: 'zh', name: '简体中文', load: () => import('./zh.js') },
];

const KEY = 'cvrm.lang';
const ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];
const INLINE = new Set(['B', 'I', 'EM', 'STRONG', 'CODE', 'KBD', 'SMALL', 'A', 'SPAN', 'U', 'BR']);

let lang = 'en';
let dict = new Map(); // English -> translation
let patterns = []; // { re, parts, out } for entries with {0}
let htmlKeys = new Set();
const listeners = new Set();
const texts = new WeakMap(); // text node -> { src, out }
const attrs = new WeakMap(); // element -> { [attr]: { src, out } }
const units = new WeakMap(); // element -> { src, out } (whole-element translations with inline tags)
let observer = null;
let busy = false;

const norm = (s) => s.replace(/\s+/g, ' ').trim();
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function compile(entries) {
  dict = new Map();
  patterns = [];
  htmlKeys = new Set();
  for (const [k, v] of Object.entries(entries)) {
    if (!v) continue;
    if (/\{\d+\}/.test(k)) {
      const order = [];
      const src = k.split(/(\{\d+\})/).map((part) => {
        const m = /^\{(\d+)\}$/.exec(part);
        if (m) { order.push(+m[1]); return '(.+?)'; }
        return escRe(part);
      }).join('');
      patterns.push({ re: new RegExp(`^${src}$`, 's'), order, out: v, len: k.length });
    } else {
      dict.set(k, v);
      if (k.includes('<')) htmlKeys.add(k);
    }
  }
  patterns.sort((a, b) => b.len - a.len); // the most specific first
}

/** Translate a piece of text (leading and trailing spaces are kept). Returns the text itself when unknown. */
export function t(text, ...vars) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  if (lang !== 'en') {
    const core = norm(text);
    const lead = text.match(/^\s*/)[0];
    const trail = text.match(/\s*$/)[0];
    const hit = lookup(core);
    if (hit != null) out = (core === text ? '' : lead) + hit + (core === text ? '' : trail);
  }
  return vars.length ? out.replace(/\{(\d+)\}/g, (_, i) => vars[+i] ?? '') : out;
}

function lookup(core, depth = 0) {
  if (!core) return null;
  const direct = dict.get(core);
  if (direct != null) return direct;
  if (depth > 2) return null;
  if (core.includes(', ')) {
    // a list of known words ("Angry, Sad")
    const parts = core.split(', ').map((x) => dict.get(x));
    if (parts.every((x) => x != null)) return parts.join(', ');
  }
  for (const p of patterns) {
    const m = p.re.exec(core);
    if (!m) continue;
    const args = [];
    p.order.forEach((n, i) => { args[n] = lookup(m[i + 1], depth + 1) ?? m[i + 1]; });
    return p.out.replace(/\{(\d+)\}/g, (_, n) => args[+n] ?? '');
  }
  return null;
}

const skipEl = (el) => !el || el.closest?.('[data-i18n-skip], script, style, textarea, canvas');

function doText(node) {
  const el = node.parentElement;
  if (skipEl(el)) return;
  const rec = texts.get(node);
  let src;
  if (rec && node.data === rec.out) src = rec.src; // our own output: translate from the original
  else src = node.data; // new text from the app
  const out = lang === 'en' ? src : t(src);
  if (out !== node.data) { busy = true; node.data = out; busy = false; }
  if (out !== src || rec) texts.set(node, { src, out });
}

function doAttrs(el) {
  if (skipEl(el)) return;
  let map = attrs.get(el);
  for (const a of ATTRS) {
    const cur = el.getAttribute(a);
    if (cur == null) continue;
    const rec = map?.[a];
    const src = rec && cur === rec.out ? rec.src : cur;
    const out = lang === 'en' ? src : t(src);
    if (out !== cur) { busy = true; el.setAttribute(a, out); busy = false; }
    if (out !== src || rec) { map ??= {}; map[a] = { src, out }; attrs.set(el, map); }
  }
}

function doUnit(el) {
  // an element whose text holds a few inline tags (<b>, <code>...) is translated as one sentence
  if (!htmlKeys.size && !units.has(el)) return false;
  if (skipEl(el) || !el.firstElementChild) return false;
  const rec = units.get(el);
  const cur = norm(el.innerHTML);
  let src;
  if (rec && cur === rec.out) src = rec.src;
  else {
    if (![...el.children].every((c) => INLINE.has(c.tagName) && !c.firstElementChild)) return false;
    src = cur;
  }
  const out = lang === 'en' ? src : (dict.get(src) ?? src);
  if (!rec && out === src) return false;
  if (out !== cur) { busy = true; el.innerHTML = out; busy = false; }
  units.set(el, { src, out });
  return true;
}

function walk(root) {
  if (root.nodeType === 3) return doText(root);
  if (root.nodeType !== 1) return;
  if (skipEl(root)) return;
  if (doUnit(root)) { doAttrs(root); return; }
  doAttrs(root);
  for (let c = root.firstChild; c; c = c.nextSibling) walk(c);
}

function translateAll() {
  walk(document.body);
  document.title = t(titleSrc);
  for (const m of document.querySelectorAll('meta[name="description"], meta[property="og:title"], meta[property="og:description"]')) {
    m._src ??= m.content;
    m.content = lang === 'en' ? m._src : t(m._src);
  }
  document.documentElement.lang = lang;
}

let titleSrc = '';

function start() {
  if (observer) return;
  observer = new MutationObserver((records) => {
    if (busy) return;
    busy = true;
    const todo = new Set();
    for (const r of records) {
      if (r.type === 'characterData') todo.add(r.target);
      else if (r.type === 'attributes') todo.add(r.target);
      else for (const n of r.addedNodes) todo.add(n);
      if (r.type === 'childList' && r.target.nodeType === 1 && units.has(r.target)) todo.add(r.target);
    }
    busy = false;
    for (const n of todo) {
      if (!n.isConnected) continue;
      if (n.nodeType === 3) doText(n);
      else walk(n);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS });
}

export const getLang = () => lang;
export const onLang = (fn) => (listeners.add(fn), () => listeners.delete(fn));

export async function setLang(code, { save = true } = {}) {
  const entry = LANGS.find((l) => l.code === code) ?? LANGS[0];
  let entries = {};
  if (entry.load) {
    try { entries = (await entry.load()).default ?? {}; } catch (err) { console.warn('[i18n] could not load', entry.code, err); return; }
  }
  lang = entry.code;
  compile(entries);
  if (save) try { localStorage.setItem(KEY, lang); } catch { /* private mode */ }
  translateAll();
  for (const fn of listeners) fn(lang);
}

function pick() {
  try { const s = localStorage.getItem(KEY); if (s && LANGS.some((l) => l.code === s)) return s; } catch { /* ignore */ }
  const nav = (navigator.languages?.[0] ?? navigator.language ?? 'en').toLowerCase();
  return LANGS.find((l) => l.code !== 'en' && nav.startsWith(l.code))?.code ?? 'en';
}

/** Start translating the page. Call once, after the interface exists. */
export async function initI18n() {
  titleSrc = document.title;
  start();
  const code = pick();
  if (code !== 'en') await setLang(code, { save: false });
  else document.documentElement.lang = 'en';
  document.documentElement.dataset.i18nReady = '1';
}

/** A language picker bound to a <select>. */
export function bindLangSelect(select) {
  select.dataset.i18nSkip = '';
  select.replaceChildren(...LANGS.map((l) => Object.assign(document.createElement('option'), { value: l.code, textContent: l.name })));
  select.value = lang;
  select.addEventListener('change', () => setLang(select.value));
  onLang((c) => { select.value = c; });
}
