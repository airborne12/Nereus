// Serves the JavaScript and Python SDKs directly from the Nereus API server:
//   GET /sdk/nereus.mjs            -> single-file ESM module
//   GET /sdk/nereus-sdk.tgz        -> npm-installable tarball (`npm i $NEREUS_URL/sdk/nereus-sdk.tgz`)
//   GET /sdk/nereus-python.tar.gz  -> pip-installable sdist (`pip install $NEREUS_URL/sdk/nereus-python.tar.gz`)
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

function readSdk(relPath: string): Buffer {
  return readFileSync(new URL(`../../../../sdk/${relPath}`, import.meta.url));
}

/** Build a deterministic POSIX USTAR tar.gz archive in memory without external tar binaries. */
function buildTarGz(entries: readonly { name: string; content: Buffer }[]): Buffer {
  const mtimeOctal = (1735689600).toString(8).padStart(11, '0') + '\0';
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    if (Buffer.byteLength(entry.name, 'utf8') > 100) {
      throw new Error(`tar entry path exceeds 100-byte USTAR limit: ${entry.name}`);
    }
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(entry.content.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write(mtimeOctal, 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // spaces while computing header checksum
    header.write('0', 156, 1, 'ascii'); // normal file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header, entry.content);
    const pad = (512 - (entry.content.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

export const NEREUS_JS_MJS = readSdk('js/index.mjs');

export const NEREUS_JS_TGZ = buildTarGz([
  { name: 'package/package.json', content: readSdk('js/package.json') },
  { name: 'package/index.mjs', content: NEREUS_JS_MJS },
  { name: 'package/index.d.mts', content: readSdk('js/index.d.mts') },
]);

export const NEREUS_PYTHON_TGZ = buildTarGz([
  { name: 'nereus-0.2.0/pyproject.toml', content: readSdk('python/pyproject.toml') },
  { name: 'nereus-0.2.0/README.md', content: readSdk('python/README.md') },
  { name: 'nereus-0.2.0/nereus/__init__.py', content: readSdk('python/nereus/__init__.py') },
]);
