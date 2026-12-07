import { h } from './dom.js';
import { editsOf, isEdited, propDefaultName } from './exportVrm.js';

/**
 * The Export panel: one card per edited texture with a checkbox for every edit that can be baked into the .vrm
 * (replacement image, recolour, transparency, hidden parts, and each UV effect layer, which gets flattened into the texture).
 * Unticked edits stay out of the file. Chowder layers are listed but can't be baked.
 */
export function initExportPanel({ list, propsList, texCount, propCount, sizeSelect, selectAll, selectNone, summary, textures, props }) {
  const keeps = new Map(); // group key -> { replace, recolour, opacity, hidden, off: Set of layer ids left out }
  const propKeeps = new Map(); // prop id -> { include, name }
  const propKeep = (p) => {
    if (!propKeeps.has(p.id)) propKeeps.set(p.id, { include: true, name: '' });
    return propKeeps.get(p.id);
  };
  const placed = () => props.props.filter((p) => p.visible && p.opacity > 0);
  const keepOf = (g) => {
    if (!keeps.has(g.key)) keeps.set(g.key, { replace: true, recolour: true, colorize: true, opacity: true, hidden: true, paint: true, name: '', off: new Set() });
    return keeps.get(g.key);
  };

  /** [{ id, label, note?, disabled?, get, set }] for the edits this group actually has. */
  function rows(g) {
    const e = editsOf(g);
    const k = keepOf(g);
    const out = [];
    if (e.replace) out.push({ label: 'Replacement image', note: g.replace.media?.animated || g.replace.texture?.image?.videoWidth ? 'current frame' : '', get: () => k.replace, set: (v) => (k.replace = v) });
    if (e.recolour) out.push({ label: 'Recolour', get: () => k.recolour, set: (v) => (k.recolour = v) });
    if (e.colorize) out.push({ label: 'Colorize', get: () => k.colorize, set: (v) => (k.colorize = v) });
    if (e.opacity) out.push({ label: 'Transparency', get: () => k.opacity, set: (v) => (k.opacity = v) });
    if (e.hidden) out.push({ label: 'Hidden', note: 'part is removed', get: () => k.hidden, set: (v) => (k.hidden = v) });
    if (e.paint) out.push({ label: 'Texture painting', note: 'flattened into the texture', get: () => k.paint, set: (v) => (k.paint = v) });
    for (const l of g.layers.filter((x) => x.on && x.layer)) {
      const n = g.layers.indexOf(l) + 1;
      const uv = l.mode === 'uv';
      out.push({
        label: `Effect layer ${n}`,
        note: uv ? 'flattened into the texture' : "Chowder, can't be baked",
        disabled: !uv,
        get: () => uv && !k.off.has(l.id),
        set: (v) => (v ? k.off.delete(l.id) : k.off.add(l.id)),
      });
    }
    return out;
  }

  function render() {
    const edited = textures.groups.filter((g) => !g.prop && isEdited(g));
    list.replaceChildren();
    if (!edited.length) list.append(h('p', { class: 'tx-empty' }, 'No textures have been edited yet. Replace, recolour, hide or add effect layers in the Textures panel and they will show up here.'));
    for (const g of edited) {
      const rs = rows(g);
      const master = h('input', { type: 'checkbox', 'aria-label': `Keep every edit of ${g.label}` });
      const boxes = [];
      const sync = () => {
        const live = rs.filter((r) => !r.disabled);
        const on = live.filter((r) => r.get()).length;
        master.checked = live.length > 0 && on === live.length;
        master.indeterminate = on > 0 && on < live.length;
        master.disabled = !live.length;
        boxes.forEach(([b, r]) => (b.checked = r.get()));
        updateSummary();
      };
      master.addEventListener('change', () => {
        rs.filter((r) => !r.disabled).forEach((r) => r.set(master.checked));
        sync();
      });
      const rowEls = rs.map((r) => {
        const b = h('input', { type: 'checkbox', disabled: r.disabled });
        b.addEventListener('change', () => {
          r.set(b.checked);
          sync();
        });
        boxes.push([b, r]);
        return h('label', { class: `ex-row${r.disabled ? ' is-off' : ''}` }, b, h('span', {}, r.label, r.note ? h('small', {}, ` ${r.note}`) : null));
      });
      const name = h('input', { type: 'text', class: 'ex-name', placeholder: g.label, value: keepOf(g).name, maxlength: 60, 'aria-label': `Name of ${g.label} in the exported file` });
      name.addEventListener('input', () => (keepOf(g).name = name.value));
      list.append(h('div', { class: 'ex-card' }, h('label', { class: 'ex-head' }, master, h('b', {}, g.label)), h('label', { class: 'ex-namerow' }, 'Name in file', name), ...rowEls));
      sync();
    }
    texCount.textContent = edited.length ? `(${edited.length})` : '';
    renderProps();
    updateSummary();
  }

  function renderProps() {
    const list2 = placed();
    propsList.replaceChildren();
    propCount.textContent = list2.length ? `(${list2.length})` : '';
    if (!list2.length) propsList.append(h('p', { class: 'tx-empty' }, 'No visible props. Props that are hidden or fully transparent are not exported.'));
    for (const p of list2) {
      const k = propKeep(p);
      const box = h('input', { type: 'checkbox', checked: k.include, 'aria-label': `Export ${p.name}` });
      box.addEventListener('change', () => {
        k.include = box.checked;
        updateSummary();
      });
      const name = h('input', { type: 'text', class: 'ex-name', placeholder: propDefaultName(p), value: k.name, maxlength: 60, 'aria-label': `Name of ${p.name} in the exported file` });
      name.addEventListener('input', () => (k.name = name.value));
      propsList.append(h('div', { class: 'ex-card' }, h('label', { class: 'ex-head' }, box, h('b', {}, p.name)), h('label', { class: 'ex-namerow' }, 'Name in file', name)));
    }
  }

  function setAll(v) {
    for (const g of textures.groups.filter((g) => !g.prop && isEdited(g))) {
      const k = keepOf(g);
      Object.assign(k, { replace: v, recolour: v, colorize: v, opacity: v, hidden: v, paint: v });
      k.off = v ? new Set() : new Set(g.layers.map((l) => l.id));
    }
    render();
  }
  selectAll.addEventListener('click', () => setAll(true));
  selectNone.addEventListener('click', () => setAll(false));

  function updateSummary() {
    const o = options();
    let flat = 0;
    let other = 0;
    for (const g of textures.groups.filter((g) => !g.prop && isEdited(g))) {
      const e = editsOf(g);
      const k = o.textures[g.key];
      flat += k.layers.length;
      other += (e.replace && k.replace) + (e.recolour && k.recolour) + (e.colorize && k.colorize) + (e.opacity && k.opacity) + (e.hidden && k.hidden) + (e.paint && k.paint);
    }
    const s = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
    summary.textContent = `${s(flat, 'layer')} flattened, ${s(other, 'other edit')}, ${s(o.propCount, 'prop')} exported.`;
  }

  /** The options object exportVrm takes. */
  function options() {
    const textureOpts = {};
    for (const g of textures.groups) {
      if (g.prop) continue; // props take every edit they have (see exportVrm)
      if (!isEdited(g)) {
        textureOpts[g.key] = { replace: false, recolour: false, colorize: false, opacity: false, hidden: false, paint: false, layers: [] }; // untouched textures have nothing to bake
        continue;
      }
      const k = keepOf(g);
      textureOpts[g.key] = { name: k.name.trim(), replace: k.replace, recolour: k.recolour, colorize: k.colorize, opacity: k.opacity, hidden: k.hidden, paint: k.paint, layers: editsOf(g).layers.filter((l) => !k.off.has(l.id)).map((l) => l.id) };
    }
    const items = {};
    for (const p of placed()) items[p.id] = { include: propKeep(p).include, name: propKeep(p).name.trim() };
    const propCount = Object.values(items).filter((i) => i.include).length;
    return { textures: textureOpts, props: { items }, propCount, maxSize: +sizeSelect.value || 4096 };
  }

  return { render, options };
}
