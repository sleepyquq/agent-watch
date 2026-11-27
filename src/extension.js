import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile, mkdtemp } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';

export const extensionVersion = '0.2.0';
const digest = '5eb3472ba9fd5ba00473c1d5e2008b9fe0783fc5a70b4b09657c6f1b8c5c8896';
const releaseUrl = 'https://github.com/aeroxy/blob-downloader/releases/download/0.2.0/blob-downloader-0.2.0-chrome.zip';
const defaultCache = fileURLToPath(new URL('../.cache/', import.meta.url));

async function isInstalled(path) {
  try {
    const marker = (await readFile(join(path, '.release-sha256'), 'utf8')).trim();
    const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'));
    return marker === digest && manifest.version === extensionVersion && manifest.name === 'Blob Downloader';
  } catch {
    return false;
  }
}

export async function ensureExtension({ zipPath, signal } = {}) {
  signal?.throwIfAborted();
  const cache = resolve(process.env.VIDEO_FRAME_CACHE_DIR || defaultCache);
  const destination = join(cache, 'blob-downloader-' + extensionVersion);
  if (!zipPath && await isInstalled(destination)) return destination;

  const local = zipPath || process.env.VIDEO_FRAME_BLOB_ZIP;
  let archive;
  if (local) {
    archive = await readFile(local, { signal });
  } else {
    const downloadSignal = AbortSignal.timeout(45000);
    let response;
    try {
      response = await fetch(releaseUrl, {
        signal: signal ? AbortSignal.any([signal, downloadSignal]) : downloadSignal,
      });
    } catch (error) {
      throw new Error('Could not load the Blob Downloader release. Run npm run setup -- --zip <release.zip>.', { cause: error });
    }
    if (!response.ok) throw new Error('Blob Downloader release returned HTTP ' + response.status);
    archive = Buffer.from(await response.arrayBuffer());
  }
  if (createHash('sha256').update(archive).digest('hex') !== digest) {
    throw new Error('The Blob Downloader release checksum does not match.');
  }
  if (await isInstalled(destination)) return destination;

  await mkdir(cache, { recursive: true });
  const staging = await mkdtemp(join(cache, '.blob-downloader-'));
  try {
    for (const [name, bytes] of Object.entries(unzipSync(archive))) {
      const path = resolve(staging, name);
      if (!path.startsWith(staging + sep)) throw new Error('Unexpected path in extension release');
      if (name.endsWith('/')) {
        await mkdir(path, { recursive: true });
      } else {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, bytes, { signal });
      }
    }
    await writeFile(join(staging, '.release-sha256'), digest, { signal });
    try {
      await rename(staging, destination);
    } catch (error) {
      if (!await isInstalled(destination)) throw error;
    }
    return destination;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
