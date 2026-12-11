import { BLEND_MODES } from './studio/paint/blend.ts';
import { MEDIA_ACCEPT } from './media.js';
import { icon } from './icons.js';
import { MAX_LAYERS } from './flatMaterial.js';
import { PROP_BONES } from './props.js';
import { wrapSlider } from './sliderNumber.js';
import { exportTexturePng, exportUvPng } from './paintKit.js';

/** Tiny DOM helper: h('div', {class:'x', onclick}, child, child...) */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}

/**
 * The left-hand texture panel: one row per texture on the model, each with
 * Hide, Replace and Effect (spray / follow-UV layer + mask) controls.
 */
/** Has this texture been changed, painted or hidden? */
const edited = (g) =>
  g.hidden || g.opacity < 1 || !!g.replace || !!g.paintCanvas || g.hsl.h !== 0 || g.hsl.s !== 1 || g.hsl.l !== 0 || (!!g.tint?.on && g.tint.amount > 0) || g.layers.some((l) => l.on && l.layer);

export function initTexturePanel({ list, filter, count, showAllBtn, manager, toast, getBase = () => 'avatar', openPaint = null }) {
  const empty = h('p', { class: 'tx-empty' }, 'Load a model to see its textures.');

  function pick(g, slot, layer) {
    const input = h('input', { type: 'file', accept: MEDIA_ACCEPT });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      toast(`Loading ${file.name}…`, 0);
      try {
        const media = await manager.setFile(g, slot, file, layer);
        toast(media.note ?? (media.animated ? 'Animated texture ready.' : 'Texture applied.'), media.note ? 7000 : 2500);
      } catch (err) {
        console.error(err);
        toast(err.message || 'Could not load that file.', 7000);
      }
    });
    input.click(); // must run inside the tap handler so mobile browsers allow the picker
  }

  function fileRow(g, label, media, slot, layer) {
    return h(
      'div',
      { class: 'fr' },
      h('span', { class: 'fl' }, label),
      h('button', { type: 'button', onclick: () => pick(g, slot, layer) }, media ? 'Change' : 'Choose…'),
      media
        ? [
            h('span', { class: 'fn', title: media.name }, media.animated ? icon('film') : null, media.name),
            h('button', { type: 'button', class: 'x', title: 'Remove', 'aria-label': `Remove ${label}`, onclick: () => manager.clearFile(g, slot, layer) }, icon('x')),
          ]
        : null
    );
  }

  /** A label, a slider and a box for typing the exact value. onInput runs while dragging/typing, onCommit when done. */
  function sliderRow(label, { min, max, step, value, unit = '', disabled = false, title = '', aria, onInput, onCommit }) {
    const slider = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': aria ?? label });
    slider.disabled = disabled;
    const wrap = wrapSlider(slider, unit);
    slider.addEventListener('input', () => onInput(+slider.value));
    slider.addEventListener('change', () => onCommit(+slider.value));
    return h('div', { class: 'fr', title }, h('span', { class: 'fl' }, label), wrap);
  }

  /** which: 'texture' (whole texture) | 'replace' (replacement image) | 'effect' (effect layer) */
  function opacityRow(g, which = 'texture', disabled = false, layer = g.layers[0]) {
    const cur = which === 'replace' ? g.replaceOpacity : which === 'effect' ? layer.opacity : g.opacity;
    // Live while dragging (no re-render, or the slider would be rebuilt under the finger); saved on release.
    return sliderRow('Opacity', {
      min: 0, max: 100, step: 1, value: Math.round(cur * 100), unit: '%', disabled,
      aria: `${which} opacity of ${g.label}`,
      onInput: (v) => manager.setOpacity(g, v / 100, false, which, layer),
      onCommit: (v) => manager.setOpacity(g, v / 100, true, which, layer),
    });
  }

  /** Playback speed of an animated texture (0 = paused). Disabled for stills and browser-animated WebP. */
  function speedRow(g, which, media, layer = g.layers[0]) {
    const cur = which === 'replace' ? g.replaceSpeed : layer.speed;
    return sliderRow('Speed', {
      min: 0, max: 4, step: 0.05, value: cur, unit: '×', disabled: !media?.speedable,
      title: media && !media.speedable ? 'Speed only works on animated GIF, APNG, WebP (with WebCodecs) and video' : '',
      aria: `${which} animation speed of ${g.label}`,
      onInput: (v) => manager.setSpeed(g, v, false, which, layer),
      onCommit: (v) => manager.setSpeed(g, v, true, which, layer),
    });
  }

  /** Hue / saturation / lightness of the texture itself (effect layers keep their own colours). */
  function hslGroup(g) {
    const defs = [
      ['Hue', 'h', -180, 180, 1, '°', 1],
      ['Saturation', 's', 0, 200, 1, '%', 100],
      ['Lightness', 'l', -100, 100, 1, '%', 100],
    ];
    const rows = defs.map(([label, key, min, max, step, unit, scale]) =>
      sliderRow(label, {
        min, max, step, unit, value: Math.round(g.hsl[key] * scale), aria: `${label} of ${g.label}`,
        onInput: (v) => manager.setHsl(g, { [key]: v / scale }, false),
        onCommit: (v) => manager.setHsl(g, { [key]: v / scale }, true),
      })
    );
    const dirty = g.hsl.h !== 0 || g.hsl.s !== 1 || g.hsl.l !== 0;
    return h('div', { class: 'grp' }, h('h4', {}, 'Recolour'), ...rows,
      h('button', { type: 'button', class: 'reset', disabled: !dirty, onclick: () => manager.setHsl(g, { h: 0, s: 1, l: 0 }) }, 'Reset colour'));
  }

  /** Colorize: hue and saturation from a colour, the texture keeps its own lightness. */
  function tintGroup(g) {
    const pick = h('input', { type: 'color', value: g.tint.color, 'aria-label': `Colorize colour of ${g.label}` });
    pick.addEventListener('input', () => manager.setTint(g, { color: pick.value }, false));
    pick.addEventListener('change', () => manager.setTint(g, { color: pick.value }, true));
    const on = h('input', { type: 'checkbox', checked: g.tint.on, 'aria-label': `Colorize ${g.label}` });
    on.addEventListener('change', () => manager.setTint(g, { on: on.checked }));
    return h('div', { class: 'grp' }, h('h4', {}, 'Colorize'),
      h('label', { class: 'chk' }, on, ' Keep the texture\'s light and dark, take the colour below'),
      h('label', {}, 'Colour ', pick),
      sliderRow('Amount', {
        min: 0, max: 100, step: 1, value: Math.round(g.tint.amount * 100), unit: '%', disabled: !g.tint.on,
        aria: `Colorize amount of ${g.label}`,
        onInput: (v) => manager.setTint(g, { amount: v / 100 }, false),
        onCommit: (v) => manager.setTint(g, { amount: v / 100 }, true),
      }));
  }

  const boneSearch = new Set();
  /** Search every bone in the skeleton (hair, tail, accessories, fingers...), as in the Props panel. */
  function skeletonPicker(g, l, key) {
    const all = [...(manager.skeletonBones?.() ?? new Map())].map(([id, b]) => ({ id, label: b.label }));
    const items = all.slice(0, 600).map((b) =>
      h('button', {
        type: 'button', class: `pr-bone${b.id === l.follow.bone ? ' on' : ''}`, 'data-label': b.label.toLowerCase(),
        onclick: () => { boneSearch.delete(key); manager.setFollow(g, { bone: b.id }, true, l); },
      }, b.label));
    const empty = h('p', { class: 'tx-empty', hidden: true }, 'No bone matches.');
    const input = h('input', {
      type: 'search', class: 'pr-search', placeholder: `Search ${all.length} bones…`, 'aria-label': 'Search bones', autocomplete: 'off', spellcheck: 'false',
      oninput: () => {
        const q = input.value.trim().toLowerCase();
        let shown = 0;
        for (const el of items) { const hit = !q || el.dataset.label.includes(q); el.hidden = !hit; if (hit) shown++; }
        empty.hidden = shown > 0;
      },
    });
    queueMicrotask(() => input.focus());
    return h('div', { class: 'pr-picker' }, input, h('div', { class: 'pr-bones' }, items, empty),
      all.length > 600 ? h('p', { class: 'tx-empty' }, `Showing the first 600 of ${all.length}. Search to narrow.`) : null,
      h('button', { type: 'button', class: 'pr-reset', onclick: () => { boneSearch.delete(key); manager.emit(); } }, 'Close'));
  }

  /** Chowder only: pin the layer to a bone so it moves with the avatar. Off by default. */
  function followRows(g, l, i) {
    const f = l.follow;
    const on = h('input', { type: 'checkbox', checked: f.on, 'aria-label': `Layer ${i + 1} follow a bone`, onchange: (ev) => manager.setFollow(g, { on: ev.target.checked }, true, l) });
    const key = `${g.key}:${l.id}`;
    const custom = f.bone.startsWith('n:') ? manager.skeletonBones?.().get(f.bone) : null;
    const humanBones = PROP_BONES.filter(([b]) => manager.hasHumanBone?.(b) || b === f.bone);
    const rows = [
      h('label', { class: 'sw', title: 'Pin this Chowder layer to a bone so it moves with the avatar' }, on, 'Follow a bone'),
    ];
    if (f.on) {
      rows.push(
        h('div', { class: 'fr' }, h('span', { class: 'fl' }, 'Bone'),
          h('select', {
            'aria-label': `Layer ${i + 1} bone`,
            onchange: (ev) => {
              if (ev.target.value === '__other__') { boneSearch.add(key); manager.emit(); return; }
              boneSearch.delete(key);
              manager.setFollow(g, { bone: ev.target.value }, true, l);
            },
          },
          custom ? h('option', { value: f.bone, selected: true }, `Other: ${custom.label}`) : null,
          ...humanBones.map(([id, label]) => h('option', { value: id, selected: !custom && f.bone === id }, label)),
          h('option', { value: '__other__' }, 'Other bones…'))),
        boneSearch.has(key) ? skeletonPicker(g, l, key) : null,
        sliderRow('Size', { min: 5, max: 150, step: 1, value: Math.round(f.size * 100), unit: '%', aria: `Layer ${i + 1} follow size`,
          onInput: (v) => manager.setFollow(g, { size: v / 100 }, false, l), onCommit: (v) => manager.setFollow(g, { size: v / 100 }, true, l) }),
        sliderRow('Left / right', { min: -100, max: 100, step: 1, value: Math.round(f.x * 100), unit: '%', aria: `Layer ${i + 1} follow left / right`,
          onInput: (v) => manager.setFollow(g, { x: v / 100 }, false, l), onCommit: (v) => manager.setFollow(g, { x: v / 100 }, true, l) }),
        sliderRow('Up / down', { min: -100, max: 100, step: 1, value: Math.round(f.y * 100), unit: '%', aria: `Layer ${i + 1} follow up / down`,
          onInput: (v) => manager.setFollow(g, { y: v / 100 }, false, l), onCommit: (v) => manager.setFollow(g, { y: v / 100 }, true, l) }),
        sliderRow('Tilt', { min: -180, max: 180, step: 1, value: Math.round(f.rx), unit: '°', aria: `Layer ${i + 1} follow tilt`,
          onInput: (v) => manager.setFollow(g, { rx: v }, false, l), onCommit: (v) => manager.setFollow(g, { rx: v }, true, l) }),
        sliderRow('Turn', { min: -180, max: 180, step: 1, value: Math.round(f.ry), unit: '°', aria: `Layer ${i + 1} follow turn`,
          onInput: (v) => manager.setFollow(g, { ry: v }, false, l), onCommit: (v) => manager.setFollow(g, { ry: v }, true, l) }),
        sliderRow('Roll', { min: -180, max: 180, step: 1, value: Math.round(f.rz), unit: '°', aria: `Layer ${i + 1} follow roll`,
          onInput: (v) => manager.setFollow(g, { rz: v }, false, l), onCommit: (v) => manager.setFollow(g, { rz: v }, true, l) })
      );
    }
    return h('div', { class: 'follow' }, ...rows);
  }

  /** One effect layer. Position 0 is the bottom of the stack (just above the texture). */
  function layerCard(g, l, i) {
    const n = g.layers.length;
    const top = i === n - 1;
    const arrow = (label, delta, disabled, glyph) =>
      h('button', { type: 'button', class: 'x', title: label, 'aria-label': `${label}: layer ${i + 1}`, disabled, onclick: () => manager.moveLayer(g, l, delta) }, glyph);
    return h(
      'div',
      { class: `ly${l.on && l.layer ? '' : ' off'}` },
      h(
        'div',
        { class: 'ly-head' },
        h('b', {}, `Layer ${i + 1}`),
        h('span', { class: 'ly-pos' }, n === 1 ? '' : top ? 'top' : i === 0 ? 'bottom' : ''),
        h('span', { class: 'ly-sp' }),
        arrow('Move up (draw on top of the others)', +1, top, '▲'),
        arrow('Move down (draw below the others)', -1, i === 0, '▼'),
        h('button', { type: 'button', class: 'x', title: 'Delete this layer', 'aria-label': `Delete layer ${i + 1}`, onclick: () => manager.removeLayer(g, l) }, icon('x'))
      ),
      h(
        'div',
        { class: 'seg', role: 'group', 'aria-label': `Layer ${i + 1} mode` },
        h('button', { type: 'button', 'aria-pressed': String(l.mode === 'screen'), onclick: () => manager.setMode(g, 'screen', l) }, 'Chowder'),
        h('button', { type: 'button', 'aria-pressed': String(l.mode === 'uv'), onclick: () => manager.setMode(g, 'uv', l) }, 'Follow UV')
      ),
      l.mode === 'screen' ? followRows(g, l, i) : null,
      fileRow(g, 'Add texture', l.layer, 'layer', l),
      h('div', { class: 'fr', title: 'How this layer mixes with the texture and the layers below it' },
        h('span', { class: 'fl' }, 'Blend'),
        h('select', { 'aria-label': `Layer ${i + 1} blend mode`, onchange: (ev) => manager.setBlend(g, ev.target.value, l) },
          ...BLEND_MODES.map(([id, label]) => h('option', { value: id, selected: (l.blend ?? 'normal') === id }, label)))),
      opacityRow(g, 'effect', !l.layer, l),
      speedRow(g, 'layer', l.layer, l),
      fileRow(g, 'Mask', l.mask, 'mask', l),
      openPaint
        ? h('button', { type: 'button', class: 'paint-cta small', disabled: !l.layer, title: l.layer ? 'Paint where this effect shows (black hides, white shows)' : 'Add a texture to this layer first',
            onclick: async () => {
              if (!manager.paintUi?.active) await openPaint(g);
              manager.paintUi?.editMask(g, l);
            } }, '✏️ Draw mask on the model')
        : null,
      h(
        'label',
        { class: 'sw' },
        h('input', { type: 'checkbox', checked: l.on && !!l.layer, disabled: !l.layer, onchange: (ev) => manager.setEffectOn(g, ev.target.checked, l) }),
        l.layer ? 'Layer on' : 'Layer on (add a texture first)'
      )
    );
  }

  function details(g) {
    const stack = g.layers.map((l, i) => layerCard(g, l, i)).reverse(); // top of the stack first, like a layer list
    return h(
      'div',
      { class: 'tx-body' },
      openPaint
        ? h(
            'div',
            { class: 'grp' },
            h('h4', {}, 'Texture paint'),
            h('div', { class: 'paint-row' },
              manager.paintUi?.active
                ? h('button', { type: 'button', class: 'paint-cta now', onclick: () => manager.paintUi.select(g) }, '🖌 Painting this texture')
                : h('button', { type: 'button', class: 'paint-cta', onclick: () => openPaint(g) }, g.paintCanvas ? '🎨 Edit painting' : '🎨 Paint on model'),
              g.paintCanvas
                ? h('label', { class: 'sw' }, h('input', { type: 'checkbox', checked: g.paintVisible !== false, onchange: (ev) => manager.setPaintVisible(g, ev.target.checked) }), 'Show painting')
                : null)
          )
        : null,
      h('div', { class: 'grp' }, h('h4', {}, 'Whole texture transparency'), opacityRow(g)),
      hslGroup(g),
      tintGroup(g),
      h('div', { class: 'grp' }, h('h4', {}, 'Replace texture'), fileRow(g, 'Image / animation', g.replace, 'replace'), opacityRow(g, 'replace', !g.replace), speedRow(g, 'replace', g.replace)),
      h(
        'div',
        { class: 'grp' },
        h('h4', {}, 'Save as PNG'),
        h('div', { class: 'seg' },
          h('button', { type: 'button', onclick: () => exportTexturePng(g, getBase()) }, 'Texture PNG'),
          h('button', { type: 'button', onclick: () => exportUvPng(g, getBase()) }, 'UV guide PNG'))
      ),
      h(
        'div',
        { class: 'grp' },
        h('h4', {}, 'Texture effects'),
        h('button', { type: 'button', class: 'add-layer', disabled: g.layers.length >= MAX_LAYERS, onclick: () => manager.addLayer(g) },
          g.layers.length >= MAX_LAYERS ? `Layer limit reached (${MAX_LAYERS})` : '+ Add layer on top'),
        ...stack,
        h('div', { class: 'ly-base' }, 'Texture (bottom)')
      ),
      h('button', { type: 'button', class: 'reset', onclick: () => manager.resetGroup(g) }, 'Reset this texture')
    );
  }

  function row(g) {
    const tags = [g.hidden && 'hidden', g.opacity < 1 && `${Math.round(g.opacity * 100)}% opaque`, g.replace && 'replaced', g.paintCanvas && 'painted', (g.hsl.h !== 0 || g.hsl.s !== 1 || g.hsl.l !== 0) && 'recoloured', ...g.layers.filter((l) => l.on && l.layer).map((l, i, all) => (all.length > 1 ? `layer ${g.layers.indexOf(l) + 1}: ` : '') + (l.mode === 'uv' ? 'UV effect' : 'spray'))].filter(Boolean);
    const sub = `${g.matNames.join(', ') || 'no material name'} · ${g.meshes.length} mesh${g.meshes.length === 1 ? '' : 'es'}`;
    return h(
      'div',
      { class: `tx${g.hidden ? ' is-hidden' : ''}${g.open ? ' open' : ''}` },
      h(
        'div',
        { class: 'tx-head' },
        h(
          'button',
          {
            type: 'button',
            class: 'tx-title',
            'aria-expanded': String(!!g.open),
            onclick: () => {
              g.open = !g.open;
              if (g.open) manager.paintUi?.select(g); // while painting, opening a texture makes it the one being painted
              render();
            },
          },
          h('span', { class: 'tx-name', title: g.label }, g.label),
          h('span', { class: 'tx-sub', title: sub }, sub),
          tags.length ? h('span', { class: 'tx-tags' }, tags.map((t) => h('em', {}, t))) : null
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'icon',
            title: g.hidden ? 'Show this texture' : 'Hide this texture and its 3D parts',
            'aria-label': g.hidden ? `Show ${g.label}` : `Hide ${g.label}`,
            'aria-pressed': String(g.hidden),
            onclick: () => manager.setHidden(g, !g.hidden),
          },
          icon(g.hidden ? 'eyeOff' : 'eye')
        )
      ),
      g.open ? details(g) : null
    );
  }

  // Categories: All, Edited (anything changed, painted or hidden), Hidden, Props.
  const CATS = [
    ['all', 'All', () => true],
    ['edited', 'Edited', (g) => edited(g)],
    ['hidden', 'Hidden', (g) => g.hidden],
    ['props', 'Props', (g) => !!g.prop],
  ];
  let cat = 'all';
  const cats = h('div', { class: 'tx-cats', role: 'tablist', 'aria-label': 'Texture categories' });
  filter.closest('.tx-tools')?.after(cats);

  function render() {
    const keep = list.scrollTop;
    const q = filter.value.trim().toLowerCase();
    const inCat = CATS.find((c) => c[0] === cat)[2];
    const shown = manager.groups.filter((g) => inCat(g) && (!q || g.label.toLowerCase().includes(q) || g.matNames.some((n) => n.toLowerCase().includes(q))));
    count.textContent = manager.groups.length ? `${manager.groups.length} texture${manager.groups.length === 1 ? '' : 's'}` : '';
    showAllBtn.hidden = !manager.groups.some((g) => g.hidden);
    cats.replaceChildren(
      ...CATS.map(([id, label, test]) => {
        const n = manager.groups.filter(test).length;
        return h('button', { type: 'button', role: 'tab', class: `tx-cat${id === cat ? ' on' : ''}`, 'aria-selected': String(id === cat), onclick: () => { cat = id; render(); } }, label, h('small', {}, String(n)));
      })
    );
    const none = h('p', { class: 'tx-empty' }, manager.groups.length ? `No ${cat === 'all' ? '' : CATS.find((c) => c[0] === cat)[1].toLowerCase() + ' '}textures${q ? ' match that search' : ' here'}.` : empty.textContent);
    list.replaceChildren(...(shown.length ? shown.map(row) : [manager.groups.length ? none : empty]));
    list.scrollTop = keep;
  }

  filter.addEventListener('input', render);
  showAllBtn.addEventListener('click', () => manager.showAll());
  manager.onChange(render);
  render();
  return { render };
}
