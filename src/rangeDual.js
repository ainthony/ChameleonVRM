// A two-handle slider: the low handle is a floor, the high handle a cap. Each handle is a normal range input, so the
// settings code binds to them by id like any other slider.
const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

export function enhanceDuals(root = document) {
  root.querySelectorAll('.dual').forEach((box) => {
    const lo = box.querySelector('.dual-lo');
    const hi = box.querySelector('.dual-hi');
    const fill = box.querySelector('.dfill');
    const nums = [lo, hi].map((input) => {
      const n = document.createElement('input');
      n.type = 'number';
      n.className = 'num';
      n.min = input.min;
      n.max = input.max;
      n.step = input.step;
      n.setAttribute('aria-label', `${input.id} (type a value)`);
      box.append(n);
      return n;
    });
    const get = (el) => +nativeValue.get.call(el);
    const draw = () => {
      const a = get(lo);
      const b = get(hi);
      fill.style.left = `${a * 100}%`;
      fill.style.right = `${(1 - b) * 100}%`;
      nums[0].value = a.toFixed(2);
      nums[1].value = b.toFixed(2);
    };
    const fire = (el) => el.dispatchEvent(new Event('input', { bubbles: true }));
    const set = (el, v) => {
      nativeValue.set.call(el, v);
      fire(el);
    };
    lo.addEventListener('input', () => {
      if (get(lo) > get(hi)) set(hi, get(lo));
      draw();
    });
    hi.addEventListener('input', () => {
      if (get(hi) < get(lo)) set(lo, get(hi));
      draw();
    });
    for (const [n, el] of [[nums[0], lo], [nums[1], hi]]) {
      n.addEventListener('change', () => {
        const v = parseFloat(n.value);
        if (!Number.isFinite(v)) return draw();
        set(el, Math.min(1, Math.max(0, v)));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    // programmatic `.value = x` (loading saved settings) redraws too
    for (const el of [lo, hi]) {
      Object.defineProperty(el, 'value', {
        configurable: true,
        get: () => nativeValue.get.call(el),
        set: (v) => {
          nativeValue.set.call(el, v);
          draw();
        },
      });
    }
    draw();
  });
}
