import { type Anchor, type Vec2, v2 } from './geom';
import { type SceneObject, type VectorDoc, type VectorLayer, type PathObject, type GroupObject, emptyDoc } from './document';

/**
 * SVG import/export for the vector document. The exporter writes layers as <g data-layer>,
 * groups as <g data-group>, and paths with cubic curves. The importer reads that dialect
 * plus plain SVG path data (M, L, H, V, C, Z, absolute and relative). It is a small
 * tokenizer, not a full SVG engine: no transforms, gradients, text or clipping yet.
 */

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const num = (n: number) => (Math.round(n * 1000) / 1000).toString();

function pathData(anchors: Anchor[], closed: boolean, size: number, extra: PathObject['subpaths'] = []): string {
  return [pathSub(anchors, closed, size), ...(extra ?? []).map((s) => pathSub(s.anchors, s.closed, size))].filter(Boolean).join(' ');
}

function pathSub(anchors: Anchor[], closed: boolean, size: number): string {
  if (anchors.length === 0) return '';
  const P = (p: Vec2) => `${num(p.x * size)} ${num(p.y * size)}`;
  const parts = [`M ${P(anchors[0].p)}`];
  const seg = (a: Anchor, b: Anchor) => {
    if (!a.out && !b.in) parts.push(`L ${P(b.p)}`);
    else parts.push(`C ${P(a.out ?? a.p)} ${P(b.in ?? b.p)} ${P(b.p)}`);
  };
  for (let i = 0; i < anchors.length - 1; i++) seg(anchors[i], anchors[i + 1]);
  if (closed && anchors.length > 1) {
    seg(anchors[anchors.length - 1], anchors[0]);
    parts.push('Z');
  }
  return parts.join(' ');
}

function objectSvg(o: SceneObject, size: number, indent: string): string {
  if (o.type === 'group') {
    const kids = o.children.map((c) => objectSvg(c, size, indent + '  ')).join('\n');
    return `${indent}<g data-group="${esc(o.name)}" data-id="${o.id}" data-visible="${o.visible ? 1 : 0}" data-locked="${o.locked ? 1 : 0}">\n${kids}\n${indent}</g>`;
  }
  const fill = o.fill ? `fill="${o.fill.color}" fill-opacity="${num(o.fill.opacity)}"` : 'fill="none"';
  const stroke = o.stroke
    ? `stroke="${o.stroke.color}" stroke-width="${num(o.stroke.width * size)}" stroke-opacity="${num(o.stroke.opacity)}" data-brush="${esc(o.stroke.brush ?? '')}"`
    : 'stroke="none"';
  return `${indent}<path id="p${o.id}" data-name="${esc(o.name)}" data-id="${o.id}" data-visible="${o.visible ? 1 : 0}" data-locked="${o.locked ? 1 : 0}" d="${pathData(o.anchors, o.closed, size, o.subpaths)}" ${fill} ${stroke} />`;
}

/** Export the document as SVG text. `size` is the texture size in pixels (the viewBox). */
export function toSvg(doc: VectorDoc, size = 1024): string {
  const layers = doc.layers
    .map((l) => {
      const kids = l.objects.map((o) => objectSvg(o, size, '    ')).join('\n');
      return `  <g data-layer="${esc(l.name)}" data-layer-id="${l.id}" data-visible="${l.visible ? 1 : 0}" data-locked="${l.locked ? 1 : 0}" opacity="${num(l.opacity)}">\n${kids}\n  </g>`;
    })
    .join('\n');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" data-format="texture-studio-vector" data-version="1">\n${layers}\n</svg>\n`;
}

// ---- import -------------------------------------------------------------

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:-]+)="([^"]*)"/g)) out[m[1]] = m[2].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
  return out;
}

/** Parse SVG path data into its subpaths (each a run of anchors that starts at an M). */
export function parseSubpaths(d: string, size: number): { anchors: Anchor[]; closed: boolean }[] {
  const tokens = d.match(/[MLHVCZmlhvcz]|-?(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?/g) ?? [];
  const subs: { anchors: Anchor[]; closed: boolean }[] = [];
  let anchors: Anchor[] = [];
  let closed = false;
  let i = 0;
  let cmd = '';
  let cur = v2(0, 0);
  let start = v2(0, 0);
  const num_ = () => Number(tokens[i++]);
  const isCmd = (t: string) => /^[A-Za-z]$/.test(t);
  // end the current subpath; a closing point equal to the first point is the same anchor
  const flush = () => {
    if (anchors.length > 1 && closed && sameAs(anchors[0].p, anchors[anchors.length - 1].p)) {
      const last = anchors.pop()!;
      anchors[0].in = last.in;
    }
    if (anchors.length) subs.push({ anchors, closed });
    anchors = [];
    closed = false;
  };
  while (i < tokens.length) {
    if (isCmd(tokens[i])) cmd = tokens[i++];
    const rel = cmd === cmd.toLowerCase();
    const C = cmd.toUpperCase();
    const ox = rel ? cur.x : 0;
    const oy = rel ? cur.y : 0;
    if (C === 'Z') {
      closed = true;
      cur = start;
      flush();
      cmd = '';
      continue;
    }
    if (C === 'M') {
      flush();
      cur = v2(num_() / size + ox, num_() / size + oy);
      start = cur;
      anchors.push({ p: cur, in: null, out: null });
      cmd = rel ? 'l' : 'L';
    } else if (C === 'L') {
      cur = v2(num_() / size + ox, num_() / size + oy);
      anchors.push({ p: cur, in: null, out: null });
    } else if (C === 'H') {
      cur = v2(num_() / size + ox, cur.y);
      anchors.push({ p: cur, in: null, out: null });
    } else if (C === 'V') {
      cur = v2(cur.x, num_() / size + oy);
      anchors.push({ p: cur, in: null, out: null });
    } else if (C === 'C') {
      const c1 = v2(num_() / size + ox, num_() / size + oy);
      const c2 = v2(num_() / size + ox, num_() / size + oy);
      const p = v2(num_() / size + ox, num_() / size + oy);
      const prev = anchors[anchors.length - 1];
      if (prev) prev.out = sameAs(c1, prev.p) ? null : c1;
      anchors.push({ p, in: sameAs(c2, p) ? null : c2, out: null });
      cur = p;
    } else {
      // unsupported command: stop rather than guess
      break;
    }
  }
  flush();
  return subs;
}

/** The first subpath of some path data (kept for callers that want one). */
export function parsePathData(d: string, size: number): { anchors: Anchor[]; closed: boolean } {
  return parseSubpaths(d, size)[0] ?? { anchors: [], closed: false };
}

const sameAs = (a: Vec2, b: Vec2) => Math.abs(a.x - b.x) < 1e-9 && Math.abs(a.y - b.y) < 1e-9;

/** Objects found outside any layer go on a new layer. */
/** Parse SVG text into a document. Unknown elements are skipped. */
export function fromSvg(text: string): VectorDoc {
  const doc = emptyDoc();
  doc.layers = [];
  doc.nextId = 1;
  const sizeMatch = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(text) ?? /width="([\d.]+)"/.exec(text);
  const size = sizeMatch ? Number(sizeMatch[1]) || 1024 : 1024;
  const stack: { list: SceneObject[]; kind: 'root' | 'layer' | 'group'; obj?: VectorLayer | GroupObject }[] = [{ list: [], kind: 'root' }];
  const top = () => stack[stack.length - 1];
  const newId = () => doc.nextId++;
  // objects outside any <g data-layer> share one imported layer, rather than one layer each
  let imported: VectorLayer | null = null;
  const addRoot = (o: SceneObject) => {
    if (!imported) {
      imported = { id: newId(), name: 'Imported', visible: true, locked: false, opacity: 1, objects: [] };
      doc.layers.push(imported);
    }
    imported.objects.push(o);
  };

  for (const m of text.matchAll(/<(\/?)(g|path)\b([^>]*?)(\/?)>/g)) {
    const [, closing, tag, body, selfClosing] = m;
    if (closing) {
      const frame = stack.pop();
      if (frame && frame.kind === 'layer') doc.layers.push({ ...(frame.obj as VectorLayer), objects: frame.list });
      if (frame && frame.kind === 'group') {
        const group = frame.obj as GroupObject;
        group.children = frame.list;
        if (top().kind === 'root') addRoot(group);
        else top().list.push(group);
      }
      continue;
    }
    const a = attrs(body);
    if (tag === 'g') {
      if (a['data-layer'] !== undefined) {
        const layer: VectorLayer = {
          id: newId(),
          name: a['data-layer'] || 'Layer',
          visible: a['data-visible'] !== '0',
          locked: a['data-locked'] === '1',
          opacity: a.opacity ? Number(a.opacity) : 1,
          objects: [],
        };
        if (selfClosing) doc.layers.push({ ...layer, objects: [] });
        else stack.push({ list: [], kind: 'layer', obj: layer });
      } else if (a['data-group'] !== undefined) {
        const group: GroupObject = {
          type: 'group',
          id: newId(),
          name: a['data-group'] || 'Group',
          children: [],
          visible: a['data-visible'] !== '0',
          locked: a['data-locked'] === '1',
        };
        if (selfClosing) top().list.push(group);
        else stack.push({ list: [], kind: 'group', obj: group });
      } else if (!selfClosing) {
        stack.push({ list: [], kind: 'group', obj: { type: 'group', id: newId(), name: 'Group', children: [], visible: true, locked: false } });
      }
      continue;
    }
    // path: every subpath becomes its own path object with the same style (a snowflake is one <path> of many shapes)
    const fillAttr = a.fill ?? 'none';
    const strokeAttr = a.stroke ?? 'none';
    const subs = parseSubpaths(a.d ?? '', size).filter((sp) => sp.anchors.length >= 2 || sp.closed);
    if (subs.length === 0) continue;
    const [first, ...rest] = subs;
    const { anchors, closed } = first;
    const obj: PathObject = {
      type: 'path',
      id: newId(),
      name: a['data-name'] || `Path ${doc.nextId}`,
      anchors,
      closed,
      ...(rest.length ? { subpaths: rest } : {}),
      fill: fillAttr === 'none' ? null : { color: fillAttr, opacity: a['fill-opacity'] !== undefined ? Number(a['fill-opacity']) : 1 },
      stroke:
        strokeAttr === 'none'
          ? null
          : {
              color: strokeAttr,
              width: (a['stroke-width'] !== undefined ? Number(a['stroke-width']) : 1) / size,
              opacity: a['stroke-opacity'] !== undefined ? Number(a['stroke-opacity']) : 1,
              brush: a['data-brush'] ? a['data-brush'] : null,
            },
      visible: a['data-visible'] !== '0',
      locked: a['data-locked'] === '1',
    };
    if (top().kind === 'root') addRoot(obj);
    else top().list.push(obj);
  }
  if (doc.layers.length === 0) doc.layers.push({ id: newId(), name: 'Layer 1', visible: true, locked: false, opacity: 1, objects: [] });
  return doc;
}
