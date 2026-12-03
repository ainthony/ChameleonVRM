import { MEDIA_ACCEPT } from './media.js';
import { icon } from './icons.js';
import { MAX_LAYERS } from './flatMaterial.js';
import { wrapSlider } from './sliderNumber.js';
import { exportTexturePng, exportUvPng } from './paintKit.js';
import { openVectorEditor } from './vectorEditor.js';
import { hasPaint } from './vectorPaint.js';

const hasGroupPaint = (g) => hasPaint(g.paintData) || hasPaint(g.basePaintData) || hasPaint(g.replacePaintData);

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
export function initTexturePanel({ list, filter, count, showAllBtn, manager, toast, previewCanvas = null, resizePreview = () => {}, getBase = () => 'avatar', texturesPanel = document.querySelector('#panel-textures'), getCameraState = () => false, onToggleCamera = async () => {}, onResetPosition = () => {}, onTPose = () => {}, getAnimationsPaused = () => false, onToggleAnimations = () => {}, onSurfacePaintModeChange = () => {}, surfaceRaycast = null, surfaceProject = null, surfaceAnchorFromUv = null, onSurfacePreviewStart = () => {}, onSurfacePreview = () => {}, onSurfacePreviewEnd = () => {} }) {
  let activeVectorEditor = null;
  let vectorEditorSession = false;
  let restoreTexturePanelHidden = true;
  let swappingVectorEditor = false;

  function launchVectorEditor(g, options = {}) {
    if (!vectorEditorSession) {
      restoreTexturePanelHidden = texturesPanel?.hidden ?? true;
      vectorEditorSession = true;
    }
    if (activeVectorEditor) {
      swappingVectorEditor = true;
      activeVectorEditor.close({ keepTexturesPanel: true });
      swappingVectorEditor = false;
    }
    const editor = openVectorEditor({
      group: g, manager, toast, previewCanvas, resizePreview, texturesPanel,
      getCameraState, onToggleCamera, onResetPosition, onTPose,
      getAnimationsPaused, onToggleAnimations, onSurfacePaintModeChange, surfaceRaycast, surfaceProject, surfaceAnchorFromUv, onSurfacePreviewStart, onSurfacePreview, onSurfacePreviewEnd,
      startInMaskMode: !!options.startInMaskMode,
      maskTargetLayer: options.maskTargetLayer ?? null,
      onSwitchTexture: (nextGroup, nextOptions) => launchVectorEditor(nextGroup, nextOptions),
      onClose: ({ keepTexturesPanel = false } = {}) => {
        if (activeVectorEditor === editor) activeVectorEditor = null;
        if (!keepTexturesPanel && !swappingVectorEditor) {
          vectorEditorSession = false;
          if (texturesPanel) {
            texturesPanel.classList.remove('ve-textures-popout');
            texturesPanel.hidden = restoreTexturePanelHidden;
            document.querySelector('#btn-textures')?.setAttribute('aria-pressed', String(!restoreTexturePanelHidden));
          }
        }
      },
    });
    activeVectorEditor = editor;
    return editor;
  }

  const empty = h('p', { class: 'tx-empty' }, 'Load a model to see its textures.');

  function maskHasEditableChanges(layer) { return !!layer && (hasPaint(layer.maskPaintData) || !!layer.maskBase?.file || !!layer.maskPaintTexture); }

  function pick(g, slot, layer) {
    const input = h('input', { type: 'file', accept: MEDIA_ACCEPT });
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      if (slot === 'mask' && maskHasEditableChanges(layer) && !window.confirm('Replace this mask source? Its editable mask artwork and saved starting frame will be discarded. The current source mask is kept unchanged unless you confirm. Continue?')) return;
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
            h('button', { type: 'button', class: 'x', title: 'Remove', 'aria-label': `Remove ${label}`, onclick: () => {
              if (slot === 'mask' && maskHasEditableChanges(layer) && !window.confirm('Remove this mask source and all editable mask artwork for this effect layer? This cannot be undone.')) return;
              manager.clearFile(g, slot, layer);
            } }, icon('x')),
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
      fileRow(g, 'Add texture', l.layer, 'layer', l),
      opacityRow(g, 'effect', !l.layer, l),
      speedRow(g, 'layer', l.layer, l),
      fileRow(g, 'Mask', l.mask, 'mask', l),
      h('label', { class: 'sw mask-invert-toggle', title: 'Reverse the mask: black reveals the effect and white hides it.' },
        h('input', { type: 'checkbox', checked: !!l.maskInverted, disabled: !l.mask && !l.maskPaintTexture && !l.maskBase && !hasPaint(l.maskPaintData), onchange: (ev) => manager.setMaskInverted(g, ev.target.checked, l) }),
        'Invert mask'),
      h('button', { type: 'button', class: 'draw-mask-btn', disabled: !l.layer, title: l.layer ? `Paint an editable UV mask for Follow UV layer ${i + 1}` : 'Add an effect texture before drawing its mask', onclick: () => {
        if (l.mask?.animated && !l.maskPaintTexture && !window.confirm('This mask is animated. Entering Draw Mask captures its current frame for editable painting, so the painted result will be static. The original animated source is preserved and can be restored with Clear mask artwork. Continue?')) return;
        launchVectorEditor(g, { startInMaskMode: true, maskTargetLayer: l });
      } }, 'Draw Mask'),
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
      h('div', { class: 'grp' }, h('h4', {}, 'Whole texture transparency'), opacityRow(g)),
      hslGroup(g),
      tintGroup(g),
      h('div', { class: 'grp tx-paint-group' }, h('h4', {}, 'Texture paint'),
        h('p', { class: 'tx-empty' }, 'Draw editable vector paths, images, and brush strokes directly on this UV texture.'),
        h('button', { type: 'button', class: 'add-layer', onclick: () => launchVectorEditor(g) }, 'Open Texture Paint'),
        h('button', { type: 'button', class: 'tx-paint-visibility', disabled: !hasGroupPaint(g), title: hasGroupPaint(g) ? 'Hide or show Texture Paint for this texture only' : 'Paint something first to enable visibility', 'aria-pressed': String(g.paintVisible !== false), onclick: () => manager.setPaintVisible(g, g.paintVisible === false) },
          icon(g.paintVisible === false ? 'eyeOff' : 'eye'), g.paintVisible === false ? ' Show paint on this texture' : ' Hide paint on this texture')),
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
    const tags = [hasGroupPaint(g) && 'painted', g.hidden && 'hidden', g.opacity < 1 && `${Math.round(g.opacity * 100)}% opaque`, g.replace && 'replaced', (g.hsl.h !== 0 || g.hsl.s !== 1 || g.hsl.l !== 0) && 'recoloured', ...g.layers.filter((l) => l.on && l.layer).map((l, i, all) => (all.length > 1 ? `layer ${g.layers.indexOf(l) + 1}: ` : '') + (l.mode === 'uv' ? 'UV effect' : 'spray'))].filter(Boolean);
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

  function render() {
    const keep = list.scrollTop;
    const q = filter.value.trim().toLowerCase();
    const shown = manager.groups.filter((g) => !q || g.label.toLowerCase().includes(q) || g.matNames.some((n) => n.toLowerCase().includes(q)));
    count.textContent = manager.groups.length ? `${manager.groups.length} texture${manager.groups.length === 1 ? '' : 's'}` : '';
    showAllBtn.hidden = !manager.groups.some((g) => g.hidden);
    list.replaceChildren(...(manager.groups.length ? shown.map(row) : [empty]));
    list.scrollTop = keep;
  }

  filter.addEventListener('input', render);
  showAllBtn.addEventListener('click', () => manager.showAll());
  manager.onChange(render);
  render();
  return { render };
}
