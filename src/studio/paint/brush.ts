import * as THREE from 'three';
import type { BrushPreset } from '../krita/kpp';
import type { Tip } from '../krita/tips';

/** What the stroker needs. Sizes are in texels of the target texture. */
export interface Brush {
  name: string;
  /** Tip key, used to cache its GPU texture. */
  tipKey: string;
  tip: Tip;
  size: number;
  spacing: number;
  /** Degrees: the tip's own angle, or the offset added to the stroke direction / stylus rotation. */
  angle: number;
  /** What turns the tip: nothing, the direction the stroke travels, or the stylus' barrel rotation. */
  rotate: 'fixed' | 'direction' | 'stylus';
  randomness: number;
  density: number;
  ratio: number;
  /** Alpha added per stamp. */
  flow: number;
  /** Maximum alpha of the whole stroke. */
  opacity: number;
  sizeFromPressure: boolean;
  /** Diameter factor at zero pressure. */
  minSizeFactor: number;
  color: THREE.Vector3;
  erase: boolean;
}

/** sRGB hex colour to linear RGB, the space the painter works in. */
export function linearFromHex(hex: string): THREE.Vector3 {
  const c = new THREE.Color(hex);
  return new THREE.Vector3(c.r, c.g, c.b);
}

/** Procedural round or square tip with a soft edge. hardness 1 = hard edge. */
export function proceduralTip(hardness: number, shape: 'circle' | 'rect', size = 128): Tip {
  const mask = new Uint8Array(size * size);
  const h = Math.min(0.999, Math.max(0, hardness));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const nx = ((x + 0.5) / size) * 2 - 1;
      const ny = ((y + 0.5) / size) * 2 - 1;
      const r = shape === 'rect' ? Math.max(Math.abs(nx), Math.abs(ny)) : Math.hypot(nx, ny);
      let a = r <= h ? 1 : Math.max(0, 1 - (r - h) / (1 - h));
      a = a * a * (3 - 2 * a); // smoothstep: no visible ring at the edge
      mask[y * size + x] = Math.round(a * 255) * (r <= 1 ? 1 : 0);
    }
  }
  return { name: `${shape} ${hardness.toFixed(2)}`, width: size, height: size, mask };
}

export function brushFromPreset(
  preset: BrushPreset | null,
  tip: Tip,
  tipKey: string,
  opts: { rotate?: Brush['rotate']; angleOffset?: number; size: number; flowScale?: number; opacityScale?: number; color: string; erase: boolean; spacing?: number }
): Brush {
  const p = preset;
  return {
    name: p?.name ?? 'Round',
    tipKey,
    tip,
    // the preset's relative size scales the slider (see BrushPreset.sizeScale)
    size: Math.max(1, opts.size * (p?.sizeScale ?? 1)),
    spacing: opts.spacing ?? p?.spacing ?? 0.1,
    angle: (p?.angle ?? 0) + (opts.angleOffset ?? 0),
    rotate: opts.rotate ?? 'fixed',
    randomness: p?.randomness ?? 0,
    density: p?.density ?? 1,
    ratio: p?.ratio ?? 1,
    flow: Math.min(1, (p?.flow ?? 1) * (opts.flowScale ?? 1)),
    opacity: Math.min(1, (p?.opacity ?? 1) * (opts.opacityScale ?? 1)),
    sizeFromPressure: p?.sizeFromPressure ?? false,
    minSizeFactor: 0.15,
    color: linearFromHex(opts.color),
    erase: opts.erase,
  };
}
