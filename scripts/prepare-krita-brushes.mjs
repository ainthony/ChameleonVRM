// Fetch and verify the CC0 Krita starter bundle before Vite starts/builds.
// The archive is downloaded only once and kept in public/ so the app can load
// it locally (including under GitHub Pages sub-path deployments).
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = resolve(root, 'public/resources/brushes');
const outputFile = resolve(outputDir, 'deevad-bundle_25.01.bundle');
const sourceUrl = 'https://www.peppercarrot.com/extras/resources/deevad-bundle_25.01.zip';
const officialSha256 = '4c628a9418fcde63abacafdcb143881f2cbbf907275cb4f72335545841cf8173';
// Maintainer-only overrides make the downloader testable with a pinned local archive.
const localArchivePath = process.env.KRITA_STARTER_BUNDLE_ARCHIVE;
const expectedSha256 = process.env.KRITA_STARTER_BUNDLE_SHA256 || officialSha256;
const maxDownloadBytes = 32 * 1024 * 1024;
const maxEntryBytes = 64 * 1024 * 1024;
const timeoutMs = 20000;

function zipEntries(buffer) {
  const sig = 0x06054b50;
  let eocd = -1;
  const min = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === sig) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Downloaded file is not a ZIP archive.');
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  if (!count || count > 2000) throw new Error('The brush archive has an invalid resource count.');
  const entries = [];
  for (let n = 0; n < count; n++) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('The brush archive has a damaged central directory.');
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function readZipEntry(buffer, entry) {
  if (entry.uncompressedSize > maxEntryBytes) throw new Error(`ZIP resource ${entry.name} exceeds the 64 MB safety limit.`);
  const offset = entry.localOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) throw new Error(`ZIP resource ${entry.name} has an invalid local header.`);
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const start = offset + 30 + nameLength + extraLength;
  const end = start + entry.compressedSize;
  if (end > buffer.length) throw new Error(`ZIP resource ${entry.name} is truncated.`);
  const compressed = buffer.subarray(start, end);
  let data;
  if (entry.method === 0) data = Buffer.from(compressed);
  else if (entry.method === 8) data = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes });
  else throw new Error(`ZIP compression method ${entry.method} is not supported for ${entry.name}.`);
  if (data.length !== entry.uncompressedSize) throw new Error(`ZIP resource ${entry.name} failed its size check.`);
  return data;
}

function extractBundle(archive) {
  const entries = zipEntries(archive);
  if (entries.some((entry) => /^paintoppresets\/.+\.kpp$/i.test(entry.name))) return archive;
  const bundleEntry = entries.find((entry) => /\.bundle$/i.test(entry.name));
  if (!bundleEntry) throw new Error('The verified download did not contain a Krita .bundle file.');
  return readZipEntry(archive, bundleEntry);
}

function verifyKritaBundle(bundle) {
  const entries = zipEntries(bundle);
  const presets = entries.filter((entry) => /^paintoppresets\/.+\.kpp$/i.test(entry.name));
  if (presets.length < 20) throw new Error(`The brush bundle contains only ${presets.length} native .kpp presets; at least 20 are required.`);
  const metaEntry = entries.find((entry) => /(^|\/)meta\.xml$/i.test(entry.name));
  if (!metaEntry) throw new Error('The brush bundle is missing its meta.xml licensing metadata.');
  const meta = readZipEntry(bundle, metaEntry).toString('utf8');
  if (!/CC[- ]?0/i.test(meta) || !/David\s+Revoy|Deevad/i.test(meta)) {
    throw new Error('The brush bundle author/license metadata did not match the verified CC0 David Revoy resource pack.');
  }
  return { count: presets.length, metadata: meta };
}

mkdirSync(outputDir, { recursive: true });
if (!process.env.FORCE_KRITA_BRUSH_REFRESH && existsSync(outputFile) && statSync(outputFile).size > 1_000_000) {
  try {
    const existing = readFileSync(outputFile);
    const result = verifyKritaBundle(existing);
    console.log(`[krita brushes] starter bundle already present (${result.count} native presets).`);
    process.exit(0);
  } catch (error) {
    console.warn(`[krita brushes] existing starter bundle failed validation (${error.message}); refreshing it.`);
  }
}

console.log(localArchivePath ? '[krita brushes] validating maintainer-supplied starter archive…' : '[krita brushes] downloading the CC0 Krita starter bundle (about 8 MB)…');
try {
  let archive;
  if (localArchivePath) {
    archive = readFileSync(resolve(localArchivePath));
  } else {
    const response = await fetch(sourceUrl, { signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    archive = Buffer.from(await response.arrayBuffer());
  }
  if (!archive.length || archive.length > maxDownloadBytes) throw new Error('Downloaded archive is empty or exceeds the 32 MB safety limit.');
  const digest = createHash('sha256').update(archive).digest('hex');
  if (digest !== expectedSha256) throw new Error(`SHA-256 verification failed (received ${digest}). The file was not installed.`);
  const bundle = extractBundle(archive);
  const result = verifyKritaBundle(bundle);
  writeFileSync(outputFile, bundle);
  console.log(`[krita brushes] installed verified CC0 bundle (${result.count} native .kpp presets) -> ${outputFile}`);
} catch (error) {
  console.warn(`[krita brushes] starter pack download skipped: ${error.name === 'TimeoutError' ? `timed out after ${timeoutMs / 1000}s` : error.message}.`);
  console.warn('[krita brushes] ChameleonVRM will still start with built-in brushes. Restore public/resources/brushes/deevad-bundle_25.01.bundle or retry the automatic download with: npm run prepare-brushes');
}
