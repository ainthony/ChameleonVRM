import { pngText, isPng } from './png';

/**
 * A brush tip as an 8-bit alpha mask. Krita and GIMP tips come in three formats:
 *  - .gbr  GIMP single brush (header + raw pixels; black = paint in GIMP's convention)
 *  - .gih  GIMP multi-brush (text line header, then several .gbr-format cells)
 *  - .png  Krita pixel brush (alpha, or colour as mask when the preset asks for it)
 */
export interface Tip {
  name: string;
  width: number;
  height: number;
  /** width*height bytes, 255 = fully painted. */
  mask: Uint8Array;
}

const dec = new TextDecoder('latin1');

/** Read one GBR-format brush starting at `offset`. Returns the tip and the offset after it. */
export function parseGbrAt(bytes: Uint8Array, offset = 0): { tip: Tip; next: number } {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerSize = dv.getUint32(offset);
  const version = dv.getUint32(offset + 4);
  const width = dv.getUint32(offset + 8);
  const height = dv.getUint32(offset + 12);
  const bpp = dv.getUint32(offset + 16);
  if (width === 0 || height === 0 || width > 4096 || height > 4096) throw new Error('Unsupported GBR brush size');
  // version 2 has a 'GIMP' magic and a spacing field before the name; version 1 has neither
  const nameStart = version === 2 ? offset + 28 : offset + 20;
  const nameEnd = offset + headerSize;
  const name = dec.decode(bytes.subarray(nameStart, nameEnd)).replace(/\0+$/, '').trim();
  const pixStart = offset + headerSize;
  const pixLen = width * height * bpp;
  if (pixStart + pixLen > bytes.length) throw new Error('GBR brush is truncated');
  const px = bytes.subarray(pixStart, pixStart + pixLen);
  const mask = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < mask.length; i++, p += bpp) {
    if (bpp === 1) mask[i] = 255 - px[p];
    else if (bpp >= 3) {
      const lum = (px[p] * 0.299 + px[p + 1] * 0.587 + px[p + 2] * 0.114) | 0;
      const a = bpp === 4 ? px[p + 3] : 255;
      mask[i] = Math.round((a * (255 - lum)) / 255);
    }
  }
  return { tip: { name, width, height, mask }, next: pixStart + pixLen };
}

/** Parse a .gih file. Returns every cell; cell 0 is the default tip. */
export function parseGih(bytes: Uint8Array): Tip[] {
  const nl1 = bytes.indexOf(10);
  const nl2 = bytes.indexOf(10, nl1 + 1);
  if (nl1 < 0 || nl2 < 0) throw new Error('GIH header is incomplete');
  const name = dec.decode(bytes.subarray(0, nl1));
  const params = dec.decode(bytes.subarray(nl1 + 1, nl2));
  const ncells = Number(/ncells:(\d+)/.exec(params)?.[1] ?? /^(\d+)/.exec(params)?.[1] ?? 1);
  const cells: Tip[] = [];
  let off = nl2 + 1;
  for (let i = 0; i < ncells && off < bytes.length; i++) {
    const { tip, next } = parseGbrAt(bytes, off);
    cells.push({ ...tip, name: cells.length ? `${name} #${i}` : name });
    off = next;
  }
  if (!cells.length) throw new Error('GIH contains no brush cells');
  return cells;
}

/** Decode a PNG tip with the browser's image decoder. Uses colour-as-mask when requested. */
export async function parsePngTip(name: string, bytes: Uint8Array, colorAsMask = false): Promise<Tip> {
  if (!isPng(bytes)) throw new Error(`${name} is not a PNG`);
  const bitmap = await createImageBitmap(new Blob([bytes as BlobPart], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('2D canvas unavailable');
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) {
    const p = i * 4;
    const a = data[p + 3];
    if (colorAsMask) {
      const lum = data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114;
      mask[i] = Math.round((a * (255 - lum)) / 255);
    } else mask[i] = a;
  }
  return { name, width, height, mask };
}

/**
 * Some colour-as-mask tips are a painted square with the motif light on it (black background, white
 * motif). Painting them would cover the whole square with holes where the motif is. The motif is what
 * the brush should paint, so when the tip's outer edge is painted, the mask is inverted.
 */
function motifPainted(tip: Tip): Tip {
  const { width: w, height: h, mask } = tip;
  let edge = 0;
  let n = 0;
  for (let x = 0; x < w; x++) {
    edge += mask[x] + mask[(h - 1) * w + x];
    n += 2;
  }
  for (let y = 1; y < h - 1; y++) {
    edge += mask[y * w] + mask[y * w + w - 1];
    n += 2;
  }
  if (n && edge / n > 127) for (let i = 0; i < mask.length; i++) mask[i] = 255 - mask[i];
  return tip;
}

/** Decode a tip file by its extension. */
export async function decodeTipFile(name: string, bytes: Uint8Array, colorAsMask = false): Promise<Tip[]> {
  const lower = name.toLowerCase();
  let tips: Tip[];
  if (lower.endsWith('.gbr')) tips = [parseGbrAt(bytes, 0).tip];
  else if (lower.endsWith('.gih')) tips = parseGih(bytes);
  else if (lower.endsWith('.png')) tips = [await parsePngTip(name, bytes, colorAsMask)];
  else throw new Error(`Unsupported tip format: ${name}`);
  return colorAsMask ? tips.map(motifPainted) : tips;
}

/** Preset XML embedded in a .kpp file, or null if the file has none. */
export function presetXmlOf(bytes: Uint8Array): string | null {
  return pngText(bytes).get('preset') ?? null;
}
