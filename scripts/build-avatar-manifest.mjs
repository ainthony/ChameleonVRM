// Lists the example avatars in public/avatars so the app can show them on first visit.
//   <name>.vrm            the avatar
//   <name>.preset.json    optional: texture effects applied the first time it is opened
//   <name>.png|jpg|webp   optional: thumbnail (otherwise one is made the first time it loads)
//   <name>.copyright.txt  optional: the avatar's copyright / credit notice, shown in the app
// Files are shown alphabetically; prefix names with 01-, 02- ... to choose the order.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'avatars');
mkdirSync(dir, { recursive: true });

// Every file under public/avatars, as paths relative to it ("Sub/x.vrm"): a folder per example works too.
const walk = (d, rel = '') =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(resolve(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]
  );
const files = walk(dir);
const avatars = files
  .filter((f) => /\.vrm$/i.test(f))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  .map((file) => {
    const stem = file.replace(/\.vrm$/i, '');
    const base = stem.split('/').pop();
    const presetFile = `${stem}.preset.json`;
    let title = base.replace(/^\d+[-_.\s]+/, '').replace(/[_]+/g, ' ');
    if (files.includes(presetFile)) {
      try {
        title = JSON.parse(readFileSync(resolve(dir, presetFile), 'utf8')).title || title;
      } catch (err) {
        console.warn(`[avatars] ${presetFile} isn't valid JSON: ${err.message}`);
      }
    }
    const thumb = ['png', 'jpg', 'jpeg', 'webp'].map((e) => `${stem}.${e}`).find((t) => files.includes(t));
    const copyrightFile = `${stem}.copyright.txt`;
    const copyright = files.includes(copyrightFile) ? readFileSync(resolve(dir, copyrightFile), 'utf8').trim().slice(0, 500) : '';
    return { file, name: title, ...(copyright && { copyright }), ...(files.includes(presetFile) && { preset: presetFile }), ...(thumb && { thumb }) };
  });

writeFileSync(resolve(dir, 'manifest.json'), JSON.stringify({ avatars }, null, 2));
console.log(`[avatars] ${avatars.length} example avatar(s) listed`);
if (!existsSync(resolve(dir, 'README.txt'))) {
  writeFileSync(resolve(dir, 'README.txt'), 'Put example avatars here: <name>.vrm, optional <name>.preset.json and a thumbnail image. See the main README.\n');
}
