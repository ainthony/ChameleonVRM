// Lists the ready-made props in public/props so they show up in the Props panel without uploading.
//   Any image / GIF / APNG / WebP / MP4 / WebM file, or 3D model (.glb), in sub-folders too.
//   <name>.copyright.txt  optional: credit / attribution for that prop, shown in the app (first 500 characters)
// Files are shown alphabetically; prefix names with 01-, 02- ... to choose the order.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'props');
mkdirSync(dir, { recursive: true });
const walk = (d, rel = '') =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(resolve(d, e.name), `${rel}${e.name}/`) : [`${rel}${e.name}`]
  );
const all = walk(dir);
const props = all
  .filter((f) => /\.(png|apng|jpe?g|gif|webp|avif|svg|mp4|webm|glb|gltf)$/i.test(f))
  .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  .map((file) => {
    const credit = `${file.replace(/\.[^.]+$/, '')}.copyright.txt`;
    const copyright = all.includes(credit) ? readFileSync(resolve(dir, credit), 'utf8').trim().slice(0, 500) : '';
    return {
    file,
    ...(copyright && { copyright }),
    name: file.split('/').pop().replace(/\.[^.]+$/, '').replace(/^\d+[-_.\s]+/, '').replace(/_+/g, ' '),
    ...(/\.(mp4|webm)$/i.test(file) && { video: true }),
    ...(/\.(glb|gltf)$/i.test(file) && { model: true }),
    };
  });
writeFileSync(resolve(dir, 'manifest.json'), JSON.stringify({ props }, null, 2));
console.log(`[props] ${props.length} ready-made prop(s) listed`);
if (!existsSync(resolve(dir, 'README.txt'))) {
  writeFileSync(resolve(dir, 'README.txt'), 'Put ready-made props here (png, gif, webp, jpg, mp4, webm). They appear in the Props panel. See the main README.\n');
}
