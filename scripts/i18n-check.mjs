// Lists the English text that a language file has no translation for, and entries that no longer match.
// Usage: npm run i18n:check
import { readFileSync, readdirSync } from 'node:fs';
const dir = new URL('../src/i18n/', import.meta.url);
const keys = JSON.parse(readFileSync(new URL('keys.json', dir), 'utf8'));
let bad = 0;
for (const f of readdirSync(dir).filter((n) => /^[a-z]{2,3}\.js$/.test(n))) {
  const mod = await import(new URL(f, dir));
  const t = mod.default;
  const missing = keys.filter((k) => !t[k]);
  const extra = Object.keys(t).filter((k) => !keys.includes(k));
  const badPh = keys.filter((k) => t[k] && [...k.matchAll(/\{\d+\}/g)].some((m) => !t[k].includes(m[0])));
  console.log(`${f}: ${keys.length - missing.length}/${keys.length} translated, ${missing.length} missing, ${extra.length} unused, ${badPh.length} placeholder problems`);
  for (const k of missing.slice(0, 20)) console.log('   missing:', k);
  for (const k of badPh) console.log('   placeholder:', k);
  bad += missing.length + badPh.length;
}
process.exit(bad ? 1 : 0);
