import { unzlibSync } from 'fflate';

/**
 * Krita stores paint-op presets (.kpp) as PNG files whose text chunks carry the
 * preset XML. The chunk type varies between Krita versions (tEXt, zTXt or iTXt),
 * so all three are read here.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8');

export interface PngChunk {
  type: string;
  data: Uint8Array;
}

export function isPng(bytes: Uint8Array): boolean {
  return PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

export function readPngChunks(bytes: Uint8Array): PngChunk[] {
  if (!isPng(bytes)) throw new Error('Not a PNG file');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunks: PngChunk[] = [];
  let i = 8;
  while (i + 8 <= bytes.length) {
    const len = view.getUint32(i);
    const type = latin1.decode(bytes.subarray(i + 4, i + 8));
    const start = i + 8;
    const end = start + len;
    if (end > bytes.length) break; // truncated file: keep what we have
    chunks.push({ type, data: bytes.subarray(start, end) });
    i = end + 4; // skip CRC
    if (type === 'IEND') break;
  }
  return chunks;
}

/** All text chunks as keyword → text. Later chunks with the same keyword win. */
export function pngText(bytes: Uint8Array): Map<string, string> {
  const out = new Map<string, string>();
  for (const { type, data } of readPngChunks(bytes)) {
    const nul = data.indexOf(0);
    if (nul < 0) continue;
    const keyword = latin1.decode(data.subarray(0, nul));
    const rest = data.subarray(nul + 1);
    if (type === 'tEXt') {
      out.set(keyword, latin1.decode(rest));
    } else if (type === 'zTXt') {
      // compression method byte (0 = deflate), then zlib stream
      out.set(keyword, latin1.decode(unzlibSync(rest.subarray(1))));
    } else if (type === 'iTXt') {
      // compression flag, compression method, language\0, translated keyword\0, text
      const compressed = rest[0] === 1;
      let p = 2;
      p = rest.indexOf(0, p) + 1; // language tag
      p = rest.indexOf(0, p) + 1; // translated keyword
      const body = rest.subarray(p);
      out.set(keyword, utf8.decode(compressed ? unzlibSync(body) : body));
    }
  }
  return out;
}
