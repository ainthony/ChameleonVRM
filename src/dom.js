import { wrapSlider } from './sliderNumber.js';

export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (v === false || v == null) continue;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter((k) => k != null));
  return el;
}

/** A label, a slider and a box for typing the exact value. onInput runs while dragging or typing, onCommit when done. */
export function sliderRow(label, { min, max, step, value, unit = '', disabled = false, title = '', aria, onInput, onCommit }) {
  const slider = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(value), 'aria-label': aria ?? label });
  slider.disabled = disabled;
  const wrap = wrapSlider(slider, unit);
  slider.addEventListener('input', () => onInput(+slider.value));
  slider.addEventListener('change', () => onCommit(+slider.value));
  return h('div', { class: 'fr', title }, h('span', { class: 'fl' }, label), wrap);
}
