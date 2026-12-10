import { blendChannel } from './studio/paint/blend.ts';

/** The same hue / saturation / lightness recolour as the shaders, for baking into files. Works on linear 0..1 colour. */
const LUMA = [0.2126, 0.7152, 0.0722];

export const hslActive = (v) => !!v && (v.h !== 0 || v.s !== 1 || v.l !== 0);

/** Returns a function (r,g,b linear) -> [r,g,b] for an { h: degrees, s: x, l: -1..1 } recolour. */
function recolorFn(v) {
  const a = (v.h * Math.PI) / 180;
  const cs = Math.cos(a);
  const sn = Math.sin(a);
  const k = 0.57735026;
  return (r, g, b) => {
    const d = k * (r + g + b) * k * (1 - cs);
    let R = r * cs + k * (b - g) * sn + d;
    let G = g * cs + k * (r - b) * sn + d;
    let B = b * cs + k * (g - r) * sn + d;
    const y = R * LUMA[0] + G * LUMA[1] + B * LUMA[2];
    R = y + (R - y) * v.s;
    G = y + (G - y) * v.s;
    B = y + (B - y) * v.s;
    if (v.l > 0) {
      R += (1 - R) * v.l;
      G += (1 - G) * v.l;
      B += (1 - B) * v.l;
    } else {
      const m = 1 + v.l;
      R *= m;
      G *= m;
      B *= m;
    }
    return [Math.min(1, Math.max(0, R)), Math.min(1, Math.max(0, G)), Math.min(1, Math.max(0, B))];
  };
}

/** The shader's "colorize": hue and saturation from `tint` ({ color, amount }, as hsl numbers), lightness from the pixel. */
function colorizeFn(h, s, amount) {
  const f = (n, l, a) => {
    const k = (n + h * 12) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return (r, g, b) => {
    const R = Math.sqrt(r);
    const G = Math.sqrt(g);
    const B = Math.sqrt(b);
    const l = (Math.max(R, G, B) + Math.min(R, G, B)) / 2;
    const a = s * Math.min(l, 1 - l);
    const tr = f(0, l, a);
    const tg = f(8, l, a);
    const tb = f(4, l, a);
    return [r + (tr * tr - r) * amount, g + (tg * tg - g) * amount, b + (tb * tb - b) * amount];
  };
}

export const recolorLinear = (rgb, v) => (hslActive(v) ? recolorFn(v)(...rgb) : rgb);

const toLinear = new Float32Array(256).map((_, i) => {
  const c = i / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
});
const toSrgb8 = (c) => Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055));

/** Natural pixel size of an image, canvas, bitmap or video. */
export function sizeOf(img) {
  return [img?.videoWidth || img?.naturalWidth || img?.width || 1, img?.videoHeight || img?.naturalHeight || img?.height || 1];
}

/** Draw `img` (its current frame) to a canvas, recoloured when `hsl` is active. Capped at `max` pixels on a side. */
export function bakeImage(img, hsl, max = 4096, tint = null) {
  const [w0, h0] = sizeOf(img);
  const k = Math.min(1, max / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * k));
  const h = Math.max(1, Math.round(h0 * k));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  if (hslActive(hsl) || tint) {
    const data = ctx.getImageData(0, 0, w, h);
    const px = data.data;
    const fn = hslActive(hsl) ? recolorFn(hsl) : null;
    const cz = tint ? colorizeFn(tint.h, tint.s, tint.amount) : null;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] === 0) continue;
      let [r, g, b] = [toLinear[px[i]], toLinear[px[i + 1]], toLinear[px[i + 2]]];
      if (fn) [r, g, b] = fn(r, g, b);
      if (cz) [r, g, b] = cz(r, g, b);
      px[i] = toSrgb8(r);
      px[i + 1] = toSrgb8(g);
      px[i + 2] = toSrgb8(b);
    }
    ctx.putImageData(data, 0, 0);
  }
  return canvas;
}

/**
 * Flatten a texture: the base image (or plain white when there is none), recoloured, with `layers` composited over it
 * bottom to top exactly like the shader does (mix by mask luminance x layer alpha x layer opacity), in linear colour.
 * layers: [{ image, mask?, opacity, blend? (index, see studio/paint/blend.ts) }]. Layer and mask images are stretched over the base, like UV-mode layers are.
 */
export function bakeLayered({ base, hsl, tint = null, layers = [], paint = null, max = 4096 }) {
  const [w0, h0] = sizeOf(base ?? layers[0]?.image ?? paint);
  const k = Math.min(1, max / Math.max(w0, h0));
  const w = Math.max(1, Math.round(w0 * k));
  const h = Math.max(1, Math.round(h0 * k));
  const read = (img, fill) => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    if (fill) {
      x.fillStyle = fill;
      x.fillRect(0, 0, w, h);
    }
    if (img) x.drawImage(img, 0, 0, w, h);
    return { c, x, data: x.getImageData(0, 0, w, h).data };
  };
  const out = read(base, base ? null : '#fff');
  const px = out.data;
  const fn = hslActive(hsl) ? recolorFn(hsl) : null;
  const cz = tint ? colorizeFn(tint.h, tint.s, tint.amount) : null;
  const L = layers.map((l) => ({ ...l, pix: read(l.image).data, maskPix: l.mask ? read(l.mask).data : null }));
  const paintPix = paint ? read(paint).data : null;
  for (let i = 0; i < px.length; i += 4) {
    const paintAlpha = paintPix ? paintPix[i + 3] / 255 : 0;
    if (px[i + 3] === 0 && paintAlpha <= 0) continue;
    let r = toLinear[px[i]];
    let g = toLinear[px[i + 1]];
    let b = toLinear[px[i + 2]];
    if (fn) [r, g, b] = fn(r, g, b);
    if (cz) [r, g, b] = cz(r, g, b);
    for (const l of L) {
      const a = (l.pix[i + 3] / 255) * l.opacity;
      if (a <= 0) continue;
      let m = 1;
      if (l.maskPix) m = Math.min(1, Math.max(0, LUMA[0] * toLinear[l.maskPix[i]] + LUMA[1] * toLinear[l.maskPix[i + 1]] + LUMA[2] * toLinear[l.maskPix[i + 2]]));
      const t = m * a;
      let lr = toLinear[l.pix[i]];
      let lg = toLinear[l.pix[i + 1]];
      let lb = toLinear[l.pix[i + 2]];
      if (l.blend > 0) {
        // blend in gamma space like the shader, then back to linear
        const gm = (v) => Math.pow(Math.min(1, Math.max(0, v)), 1 / 2.2);
        const ln = (v) => Math.pow(Math.min(1, Math.max(0, v)), 2.2);
        lr = ln(blendChannel(l.blend, gm(r), gm(lr)));
        lg = ln(blendChannel(l.blend, gm(g), gm(lg)));
        lb = ln(blendChannel(l.blend, gm(b), gm(lb)));
      }
      r += (lr - r) * t;
      g += (lg - g) * t;
      b += (lb - b) * t;
    }
    if (paintAlpha > 0) {
      r = toLinear[paintPix[i]] * paintAlpha + r * (1 - paintAlpha);
      g = toLinear[paintPix[i + 1]] * paintAlpha + g * (1 - paintAlpha);
      b = toLinear[paintPix[i + 2]] * paintAlpha + b * (1 - paintAlpha);
      px[i + 3] = Math.round((paintAlpha + (px[i + 3] / 255) * (1 - paintAlpha)) * 255);
    }
    px[i] = toSrgb8(r);
    px[i + 1] = toSrgb8(g);
    px[i + 2] = toSrgb8(b);
  }
  out.x.putImageData(new ImageData(px, w, h), 0, 0);
  return out.c;
}

export const canvasPng = (canvas) =>
  new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? b.arrayBuffer().then((x) => resolve(new Uint8Array(x))) : reject(new Error("Couldn't encode an image."))), 'image/png')
  );
