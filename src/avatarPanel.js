import { icon } from './icons.js';
import { exampleThumb, listSaved } from './avatarLibrary.js';

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter((k) => k != null));
  return el;
}

const fmtSize = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);

/** "Select avatar": example avatars that ship with the site, plus the ones saved in this browser. */
export function initAvatarPanel({ list, getExamples, getActiveKey, onSelect, onDelete }) {
  function card({ key, name, sub, thumb, badge, credit, onDeleteClick }) {
    const active = getActiveKey() === key;
    return h(
      'div',
      { class: `av${active ? ' active' : ''}` },
      h(
        'button',
        { type: 'button', class: 'av-pick', title: credit || name, 'aria-pressed': String(active), onclick: () => onSelect(key) },
        thumb ? h('img', { src: thumb, alt: '', loading: 'lazy' }) : h('span', { class: 'av-ph' }, icon('user')),
        h('span', { class: 'av-name' }, name),
        h('span', { class: 'av-sub' }, sub),
        credit ? h('span', { class: 'av-credit' }, credit.split('\n')[0]) : null
      ),
      badge ? h('em', { class: 'av-badge' }, badge) : null,
      onDeleteClick
        ? h('button', { type: 'button', class: 'x av-del', title: `Delete ${name}`, 'aria-label': `Delete ${name}`, onclick: onDeleteClick }, icon('x'))
        : null
    );
  }

  function render() {
    const examples = getExamples();
    const saved = listSaved();
    list.replaceChildren();

    if (examples.length) {
      list.append(
        h('h3', {}, 'Examples'),
        h(
          'div',
          { class: 'av-grid' },
          examples.map((ex) =>
            card({ key: `example:${ex.file}`, name: ex.name, sub: ex.preset ? 'With effects' : 'Example', thumb: exampleThumb(ex), badge: 'Example', credit: ex.copyright })
          )
        )
      );
    }
    list.append(
      h('h3', {}, 'My avatars'),
      saved.length
        ? h(
            'div',
            { class: 'av-grid' },
            saved.map((a) =>
              card({
                key: `saved:${a.id}`,
                name: a.name,
                sub: fmtSize(a.size),
                thumb: a.thumb,
                onDeleteClick: () => {
                  if (confirm(`Delete "${a.name}" from this browser? Its texture settings are kept if you save it again.`)) onDelete(a.id);
                },
              })
            )
          )
        : h('p', { class: 'tx-empty' }, 'Avatars you upload are saved here, so you can switch between them.')
    );
  }

  return { render };
}
