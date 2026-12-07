import { unzipSync, zipSync } from 'fflate';
import { parseKpp, type BrushPreset, base64ToBytes } from './kpp';
import { decodeTipFile, type Tip } from './tips';

/**
 * A Krita resource bundle (.bundle is a zip): brush tips under brushes/,
 * paint-op presets under paintoppresets/. Tips are decoded on first use and cached.
 */
export class KritaBundle {
  readonly title: string;
  readonly presets: BrushPreset[] = [];
  readonly failed: { name: string; reason: string }[] = [];
  private readonly files: Record<string, Uint8Array>;
  private readonly kppBytes = new Map<string, Uint8Array>();
  private readonly tipCache = new Map<string, Promise<Tip>>();

  constructor(files: Record<string, Uint8Array>) {
    this.files = files;
    const meta = files['meta.xml'];
    const m = meta ? /<dc:title>([^<]*)<\/dc:title>/.exec(new TextDecoder().decode(meta)) : null;
    this.title = m?.[1] ?? 'Krita bundle';
    for (const [path, bytes] of Object.entries(files)) {
      if (!path.startsWith('paintoppresets/') || !path.endsWith('.kpp')) continue;
      const fileName = path.slice('paintoppresets/'.length);
      try {
        this.presets.push(parseKpp(bytes, fileName));
        this.kppBytes.set(this.presets[this.presets.length - 1].id, bytes);
      } catch (err) {
        this.failed.push({ name: fileName, reason: (err as Error).message });
      }
    }
    this.presets.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Accepts a .bundle, or a .zip that wraps one (the way some downloads are packed).
   */
  static fromZip(data: Uint8Array): KritaBundle {
    let files = unzipSync(data);
    const inner = Object.keys(files).find((k) => k.toLowerCase().endsWith('.bundle'));
    if (!Object.keys(files).some((k) => k.startsWith('paintoppresets/')) && inner) {
      files = unzipSync(files[inner]);
    }
    return new KritaBundle(files);
  }

  /** The decoded tip for a preset (cell 0 for multi-brush files). */
  tipFor(preset: BrushPreset): Promise<Tip> {
    if (preset.tip.kind === 'procedural') {
      return Promise.reject(new Error('procedural tips are generated, not decoded'));
    }
    const key = preset.tip.filename;
    let p = this.tipCache.get(key);
    if (!p) {
      const { embedded, colorAsMask } = preset.tip;
      const bytes = embedded ?? this.findTipBytes(key);
      if (!bytes) return Promise.reject(new Error(`Brush tip "${key}" is not in the bundle`));
      p = decodeTipFile(key, bytes, colorAsMask).then((tips) => tips[0]);
      this.tipCache.set(key, p);
    }
    return p;
  }

  /** Bytes of a tip file: first the brushes folder, then any tip with the same base name. */
  private findTipBytes(filename: string): Uint8Array | undefined {
    if (this.files[`brushes/${filename}`]) return this.files[`brushes/${filename}`];
    const base = filename.replace(/\.[^.]+$/, '').toLowerCase();
    for (const [path, bytes] of Object.entries(this.files)) {
      if (!path.startsWith('brushes/')) continue;
      if (path.slice(8).replace(/\.[^.]+$/, '').toLowerCase() === base) return bytes;
    }
    return undefined;
  }

  /** This bundle with one more paint-op preset file (a .kpp), keeping everything already loaded. */
  withPreset(name: string, bytes: Uint8Array): KritaBundle {
    return new KritaBundle({ ...this.files, [`paintoppresets/${name}`]: bytes });
  }

  /** A bundle holding one .kpp file on its own. */
  static fromPreset(name: string, bytes: Uint8Array): KritaBundle {
    return new KritaBundle({ [`paintoppresets/${name}`]: bytes });
  }

  /** The bundle as zip bytes, so a session can save it and reopen it. */
  toZip(): Uint8Array {
    return zipSync(this.files);
  }

  /** Exposed for tests and for resources embedded in a preset. */
  rawKpp(id: string): Uint8Array | undefined {
    return this.kppBytes.get(id);
  }
}

export { base64ToBytes };
