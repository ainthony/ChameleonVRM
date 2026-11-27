import { icon } from './icons.js';
import { h, sliderRow } from './dom.js';
import { PROP_BONES, MAX_PROPS, PROP_ACCEPT } from './props.js';
import { fetchPropLibrary, fetchPropFile } from './avatarLibrary.js';

/** The Props panel: images on planes that follow a bone. */
export function initPropsPanel({ list, count, addBtn, input, urlForm, urlInput, fetchRemote, manager, toast }) {
  const open = new Set();
  const searchOpen = new Set();
  const OTHER = '__other__';

  async function addFiles(files, overrides = {}) {
    for (const file of files) {
      toast(`Loading ${file.name}…`, 0);
      try {
        const p = await manager.add(file, overrides);
        open.add(p.id);
        manager.emit();
        toast(p.media.note ?? 'Prop added. Pick a bone to attach it to.', p.media.note ? 7000 : 3000);
      } catch (err) {
        console.error(err);
        toast(err.message || 'Could not load that file.', 7000);
        break;
      }
    }
  }
  urlForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      toast('Downloading…', 0);
      const file = await fetchRemote(urlInput.value);
      urlInput.value = '';
      await addFiles([file]);
    } catch (err) {
      toast(err.message, 9000);
    }
  });

  let library = [];
  fetchPropLibrary().then((l) => {
    library = l;
    render();
  });
  async function addFromLibrary(item) {
    try {
      await addFiles([await fetchPropFile(item)], { credit: item.copyright ?? '' });
    } catch (err) {
      toast(err.message, 6000);
    }
  }
  function libraryView() {
    if (!library.length) return null;
    const full = manager.props.length >= MAX_PROPS || !manager.vrm;
    return h(
      'div',
      { class: 'pr-lib' },
      h('h3', {}, 'Ready-made props'),
      h(
        'div',
        { class: 'pr-grid' },
        library.map((it) =>
          h(
            'button',
            { type: 'button', class: 'pr-item', title: it.copyright ? `${it.name}\n${it.copyright}` : it.name, disabled: full, onclick: () => addFromLibrary(it) },
            it.video || it.model ? h('span', { class: 'pr-vid' }, icon(it.model ? 'box' : 'film')) : h('img', { src: `props/${encodeURI(it.file)}`, alt: '', loading: 'lazy' }),
            h('span', {}, it.name),
            it.copyright ? h('span', { class: 'pr-cr' }, '©') : null
          )
        )
      )
    );
  }

  input.accept = PROP_ACCEPT;
  input.multiple = true;
  input.addEventListener('change', async () => {
    const files = [...(input.files ?? [])];
    input.value = '';
    await addFiles(files);
  });

  const cm = (v) => Math.round(v * 1000) / 10;
  function metres(p, key, label, min, max) {
    return sliderRow(label, {
      min, max, step: 0.5, value: cm(p[key]), unit: ' cm', aria: `${p.name} ${label}`,
      onInput: (v) => manager.update(p.id, { [key]: v / 100 }, false),
      onCommit: (v) => manager.update(p.id, { [key]: v / 100 }),
    });
  }
  function degrees(p, key, label) {
    return sliderRow(label, {
      min: -180, max: 180, step: 1, value: p[key], unit: '°', aria: `${p.name} ${label}`,
      onInput: (v) => manager.update(p.id, { [key]: v }, false),
      onCommit: (v) => manager.update(p.id, { [key]: v }),
    });
  }

  /** Search every bone in the skeleton (hair, tail, accessories, fingers...), not only the standard ones. */
  function bonePicker(p) {
    const all = [...(manager.bones ?? new Map())].map(([id, b]) => ({ id, label: b.label }));
    const items = all.slice(0, 600).map((b) =>
      h('button', {
        type: 'button', class: `pr-bone${b.id === p.bone ? ' on' : ''}`, 'data-bone': b.id, 'data-label': b.label.toLowerCase(),
        onclick: () => {
          searchOpen.delete(p.id);
          manager.update(p.id, { bone: b.id });
        },
      }, b.label)
    );
    const empty = h('p', { class: 'tx-empty', hidden: true }, 'No bone matches.');
    const input = h('input', {
      type: 'search', class: 'pr-search', placeholder: `Search ${all.length} bones…`, 'aria-label': 'Search bones', autocomplete: 'off', spellcheck: 'false',
      oninput: () => {
        const q = input.value.trim().toLowerCase();
        let shown = 0;
        for (const el of items) {
          const hit = !q || el.dataset.label.includes(q);
          el.hidden = !hit;
          if (hit) shown++;
        }
        empty.hidden = shown > 0;
      },
    });
    queueMicrotask(() => input.focus());
    return h(
      'div',
      { class: 'pr-picker' },
      input,
      h('div', { class: 'pr-bones' }, items, empty),
      all.length > 600 ? h('p', { class: 'tx-empty' }, `Showing the first 600 of ${all.length}. Search to narrow.`) : null,
      h('button', { type: 'button', class: 'pr-reset', onclick: () => { searchOpen.delete(p.id); render(); } }, 'Close')
    );
  }

  /** Hue / saturation / lightness: recolours the image or every part of the 3D model. */
  function hslBlock(p) {
    const set = (key, v, commit) => manager.update(p.id, { hsl: { ...p.hsl, [key]: v } }, commit);
    const dirty = p.hsl.h !== 0 || p.hsl.s !== 1 || p.hsl.l !== 0;
    const row = (label, key, min, max, scale, unit) =>
      sliderRow(label, {
        min, max, step: 1, value: Math.round(p.hsl[key] * scale), unit, aria: `${p.name} ${label}`,
        onInput: (v) => set(key, v / scale, false),
        onCommit: (v) => set(key, v / scale, true),
      });
    return h(
      'div',
      { class: 'pr-hsl' },
      h('div', { class: 'pr-sub' }, 'Colour', h('button', { type: 'button', class: 'pr-reset', disabled: !dirty, onclick: () => manager.update(p.id, { hsl: { h: 0, s: 1, l: 0 } }) }, 'Reset')),
      row('Hue', 'h', -180, 180, 1, '°'),
      row('Saturation', 's', 0, 200, 100, '%'),
      row('Lightness', 'l', -100, 100, 100, '%')
    );
  }

  function card(p) {
    const isOpen = open.has(p.id);
    const bones = PROP_BONES.filter(([b]) => manager.vrm?.humanoid?.getNormalizedBoneNode(b) || b === p.bone);
    const custom = p.bone.startsWith('n:') ? manager.bones?.get(p.bone) : null;
    const searching = searchOpen.has(p.id);
    const select = h(
      'select',
      {
        'aria-label': `${p.name} attach to`,
        onchange: (e) => {
          if (e.target.value === OTHER) {
            searchOpen.add(p.id);
            render();
          } else {
            searchOpen.delete(p.id);
            manager.update(p.id, { bone: e.target.value });
          }
        },
      },
      custom ? h('option', { value: p.bone, selected: true }, `Other: ${custom.label}`) : null,
      bones.map(([b, label]) => h('option', { value: b, selected: !custom && b === p.bone }, label)),
      h('option', { value: OTHER }, 'Other bones…')
    );
    const picker = searching ? bonePicker(p) : null;
    const body = isOpen
      ? h(
          'div',
          { class: 'pr-body' },
          h('div', { class: 'fr' }, h('span', { class: 'fl' }, 'Attach to'), select),
          picker,
          metres(p, 'x', 'Left / right', -100, 100),
          metres(p, 'y', 'Up / down', -100, 150),
          metres(p, 'z', 'Forward / back', -100, 100),
          metres(p, 'size', 'Size', 2, 200),
          degrees(p, 'rx', 'Tilt'),
          degrees(p, 'ry', 'Turn'),
          degrees(p, 'rz', 'Roll'),
          sliderRow('Opacity', {
            min: 0, max: 100, step: 1, value: Math.round(p.opacity * 100), unit: '%', aria: `${p.name} opacity`,
            onInput: (v) => manager.update(p.id, { opacity: v / 100 }, false),
            onCommit: (v) => manager.update(p.id, { opacity: v / 100 }),
          }),
          hslBlock(p),
          h('label', { class: 'pr-credit' }, h('span', { class: 'pr-sub' }, 'Credit / attribution'),
            h('textarea', {
              rows: '2', maxlength: '500', placeholder: 'Creator, licence, link (shown under Credits)', 'aria-label': `${p.name} credit`,
              onchange: (e) => manager.update(p.id, { credit: e.target.value.trim() }),
            }, p.credit)),
          h(
            'label',
            { class: 'chk' },
            h('input', { type: 'checkbox', checked: p.double, onchange: (e) => manager.update(p.id, { double: e.target.checked }) }),
            ' Visible from behind too'
          )
        )
      : null;
    return h(
      'div',
      { class: `pr${isOpen ? ' open' : ''}` },
      h(
        'div',
        { class: 'pr-head' },
        h(
          'button',
          {
            type: 'button', class: 'pr-name', 'aria-expanded': String(isOpen), title: p.name,
            onclick: () => {
              isOpen ? open.delete(p.id) : open.add(p.id);
              render();
            },
          },
          icon('chevron'),
          h('span', {}, p.name)
        ),
        h('button', {
          type: 'button', class: 'x', title: p.visible ? 'Hide' : 'Show', 'aria-label': `${p.visible ? 'Hide' : 'Show'} ${p.name}`,
          onclick: () => manager.update(p.id, { visible: !p.visible }),
        }, icon(p.visible ? 'eye' : 'eyeOff')),
        h('button', {
          type: 'button', class: 'x', title: 'Delete', 'aria-label': `Delete ${p.name}`,
          onclick: () => manager.remove(p.id),
        }, icon('x'))
      ),
      body
    );
  }

  /** Everything on screen that needs attribution, ready to paste into a stream description. */
  function creditsView() {
    const used = manager.props.filter((p) => p.credit);
    if (!used.length) return null;
    const text = used.map((p) => `${p.name}: ${p.credit}`).join('\n');
    return h(
      'div',
      { class: 'pr-credits' },
      h('div', { class: 'pr-sub' }, 'Credits', h('button', {
        type: 'button', class: 'pr-reset',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(text);
            toast('Credits copied.', 2000);
          } catch {
            toast('Select the text and copy it.', 3000);
          }
        },
      }, 'Copy')),
      h('pre', {}, text)
    );
  }

  function render() {
    const ps = manager.props;
    count.textContent = ps.length ? `${ps.length}/${MAX_PROPS}` : '';
    addBtn.disabled = ps.length >= MAX_PROPS;
    list.replaceChildren(
      ...(ps.length ? ps.map(card) : [h('p', { class: 'tx-empty' }, manager.vrm ? 'No props yet. Add an image, GIF, video or 3D model (.glb) and attach it to a bone.' : 'Load a model to add props.')]),
      libraryView(),
      creditsView()
    );
  }
  manager.onChange(render);
  addBtn.addEventListener('click', () => input.click());
  render();
  return { render };
}
