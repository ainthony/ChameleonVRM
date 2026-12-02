// Gives a range slider a box beside it for typing an exact value. The two stay in sync in both
// directions, including when code sets slider.value directly.
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

/** Wraps `slider` (already in the page, or not yet) and returns the wrapper element. */
export function wrapSlider(slider, unit = '') {
  if (slider.dataset.paired) return slider.parentElement;
  slider.dataset.paired = '1';

  const wrap = document.createElement('span');
  wrap.className = 'sl';
  const num = document.createElement('input');
  num.type = 'number';
  num.className = 'num';
  num.inputMode = 'decimal';
  num.min = slider.min;
  num.max = slider.max;
  num.step = slider.step && slider.step !== 'any' ? slider.step : 'any';
  num.disabled = slider.disabled;
  num.setAttribute('aria-label', `${slider.getAttribute('aria-label') ?? slider.id ?? 'value'} (type a value)`);
  const decimals = (String(slider.step).split('.')[1] ?? '').length;
  const show = () => {
    num.value = (+nativeValue.get.call(slider)).toFixed(decimals);
  };

  slider.replaceWith?.(wrap); // no-op when the slider isn't in the page yet
  wrap.append(slider, num);
  if (unit) {
    const u = document.createElement('span');
    u.className = 'u';
    u.textContent = unit;
    wrap.append(u);
  }

  // Programmatic `slider.value = x` also updates the box.
  Object.defineProperty(slider, 'value', {
    configurable: true,
    get: () => nativeValue.get.call(slider),
    set: (v) => {
      nativeValue.set.call(slider, v);
      show();
    },
  });
  slider.addEventListener('input', show);

  // Typing: applied when you press Enter or leave the box, clamped to the slider's range.
  num.addEventListener('change', () => {
    const typed = parseFloat(num.value);
    if (!Number.isFinite(typed)) return show();
    const lo = parseFloat(slider.min);
    const hi = parseFloat(slider.max);
    slider.value = Math.min(hi, Math.max(lo, typed)); // the slider snaps it to its step
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    slider.dispatchEvent(new Event('change', { bubbles: true }));
  });
  num.addEventListener('keydown', (e) => e.key === 'Enter' && num.blur());
  show();
  return wrap;
}

const UNITS = { 'view-yaw': '°', 'view-pitch': '°', 'view-zoom': '×', torsoGain: '×', steady: '', exprGain: '×', 'light-gain': '%', 'light-hue': '°', 'light-sat': '%' };

/** Add the typing box to every slider written in index.html. */
export function enhanceSliders(root = document) {
  root.querySelectorAll('input[type="range"]:not(.dual-in)').forEach((s) => wrapSlider(s, UNITS[s.id] ?? ''));
}
