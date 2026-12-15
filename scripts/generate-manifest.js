#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const COMPONENTS = new Set(['launcher', 'client', 'mods']);
const PROTECTED_GAME_FILES = new Set([
  'anim.img', 'carcols.dat', 'clothes.img', 'cutscene.img', 'default.dat',
  'default.ide', 'gta.dat', 'gta3.img', 'gta_int.img', 'gta_sa.exe',
  'gta_sa.set', 'handling.cfg', 'main.scm', 'player.img', 'script.img',
  'vehicles.img', 'weapon.dat', 'weapons.dat', 'samp.exe', 'samp.dll',
  'samp_unloaded.dll', 'vorbisfile.dll', 'd3d8.dll'
]);

function usage() {
  return `Usage:
  node scripts/generate-manifest.js --repo OWNER/REPOSITORY --component launcher|client|mods --tag RELEASE_TAG --file PATH [--file PATH ...] [--output PATH]

Options:
  --repo       GitHub repository containing the published release
  --component  Component to update (launcher, client, or mods)
  --tag        Exact tag of a published, stable GitHub Release
  --file       Local release asset; optional for client metadata registration and repeat for each launcher/mod asset
  --output     Manifest path (default: manifests/latest.json)
  --help       Show this help`;
}

function parseArgs(argv) {
  const options = { files: [], output: 'manifests/latest.json' };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === '--help') {
      options.help = true;
      continue;
    }
    if (!['--repo', '--component', '--tag', '--file', '--output'].includes(option)) {
      throw new Error(`Unknown option: ${option}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${option}`);
    index += 1;
    if (option === '--file') options.files.push(value);
    else options[option.slice(2)] = value;
  }
  return options;
}

function emptyManifest() {
  return { schemaVersion: 2, components: { launcher: null, client: null, mods: null } };
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isComponentEntry(value) {
  return isRecord(value)
    && typeof value.version === 'string'
    && value.version.length > 0
    && typeof value.releaseUrl === 'string'
    && value.releaseUrl.startsWith('https://github.com/')
    && typeof value.releaseNotes === 'string'
    && (value.publishedAt === null || typeof value.publishedAt === 'string')
    && Array.isArray(value.assets)
    && value.assets.length > 0
    && value.assets.every((asset) => isRecord(asset)
      && typeof asset.name === 'string'
      && typeof asset.url === 'string'
      && asset.url.startsWith('https://github.com/')
      && Number.isSafeInteger(asset.size)
      && asset.size >= 0
      && /^[a-f0-9]{64}$/i.test(asset.sha256 ?? '')
      && !Object.hasOwn(asset, 'installPath'));
}

async function readManifest(filePath) {
  let contents;
  try {
    contents = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return emptyManifest();
    throw error;
  }
  if (!contents.trim()) return emptyManifest();

  let manifest;
  try {
    manifest = JSON.parse(contents);
  } catch (error) {
    throw new Error(`Existing manifest is not valid JSON: ${error.message}`);
  }
  if (!isRecord(manifest)
    || manifest.schemaVersion !== 2
    || !isRecord(manifest.components)
    || Object.keys(manifest.components).some((key) => !COMPONENTS.has(key))) {
    throw new Error('Existing manifest has an unsupported structure; refusing to overwrite it.');
  }
  for (const key of COMPONENTS) {
    if (!Object.hasOwn(manifest.components, key)
      || (manifest.components[key] !== null && !isComponentEntry(manifest.components[key]))) {
      throw new Error('Existing manifest has an unsupported structure; refusing to overwrite it.');
    }
  }
  return {
    ...manifest,
    components: {
      launcher: manifest.components.launcher ?? null,
      client: manifest.components.client ?? null,
      mods: manifest.components.mods ?? null
    }
  };
}

async function readExactly(handle, position, length, description) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buffer, 0, length, position);
  if (bytesRead !== length) throw new Error(`Invalid ZIP: truncated ${description}.`);
  return buffer;
}

function validateCommonZipEntry(entryName, isDirectory) {
  if (!entryName
    || entryName.startsWith('/')
    || entryName.startsWith('\\')
    || /^[a-zA-Z]:/.test(entryName)
    || entryName.includes('\\')
    || entryName.includes(':')
    || /[\u0000-\u001f]/.test(entryName)) {
    throw new Error(`Unsafe path in ZIP: ${entryName}`);
  }
  const normalizedName = isDirectory ? entryName.slice(0, -1) : entryName;
  const segments = normalizedName.split('/');
  if (!normalizedName || segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe path in ZIP: ${entryName}`);
  }
  return normalizedName;
}

async function validateZip(filePath, component) {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const tailLength = Math.min(size, 22 + 0xffff);
    if (tailLength < 22) throw new Error('Asset is not a valid ZIP archive.');
    const tail = await readExactly(handle, size - tailLength, tailLength, 'end record');
    let endRecordOffset = -1;
    for (let offset = tail.length - 22; offset >= 0; offset -= 1) {
      if (tail.readUInt32LE(offset) === 0x06054b50
        && offset + 22 + tail.readUInt16LE(offset + 20) === tail.length) {
        endRecordOffset = offset;
        break;
      }
    }
    if (endRecordOffset < 0) throw new Error('Asset is not a valid ZIP archive.');

    const endRecord = tail.subarray(endRecordOffset);
    const diskNumber = endRecord.readUInt16LE(4);
    const directoryDisk = endRecord.readUInt16LE(6);
    const diskEntryCount = endRecord.readUInt16LE(8);
    const entryCount = endRecord.readUInt16LE(10);
    const directorySize = endRecord.readUInt32LE(12);
    const directoryOffset = endRecord.readUInt32LE(16);
    const endRecordPosition = size - tailLength + endRecordOffset;
    if (diskNumber !== 0 || directoryDisk !== 0 || diskEntryCount !== entryCount
      || entryCount === 0 || entryCount === 0xffff
      || directorySize === 0xffffffff || directoryOffset === 0xffffffff
      || directoryOffset + directorySize > endRecordPosition) {
      throw new Error('ZIP must be a non-empty, single-disk ZIP32 archive.');
    }

    const directoryEnd = directoryOffset + directorySize;
    let position = directoryOffset;
    const seenFiles = new Set();
    let fileCount = 0;
    for (let index = 0; index < entryCount; index += 1) {
      if (position + 46 > directoryEnd) throw new Error('Invalid ZIP: truncated central directory.');
      const header = await readExactly(handle, position, 46, 'central directory entry');
      if (header.readUInt32LE(0) !== 0x02014b50) throw new Error('Invalid ZIP: bad central directory signature.');

      const flags = header.readUInt16LE(8);
      const compressionMethod = header.readUInt16LE(10);
      const checksum = header.readUInt32LE(16);
      const compressedSize = header.readUInt32LE(20);
      const uncompressedSize = header.readUInt32LE(24);
      const fileNameLength = header.readUInt16LE(28);
      const extraLength = header.readUInt16LE(30);
      const commentLength = header.readUInt16LE(32);
      const startDisk = header.readUInt16LE(34);
      const externalAttributes = header.readUInt32LE(38);
      const localHeaderOffset = header.readUInt32LE(42);
      const entryEnd = position + 46 + fileNameLength + extraLength + commentLength;
      if (fileNameLength === 0 || startDisk !== 0
        || compressedSize === 0xffffffff || uncompressedSize === 0xffffffff
        || localHeaderOffset === 0xffffffff || entryEnd > directoryEnd) {
        throw new Error('Invalid ZIP: unsupported or truncated entry.');
      }
      if ((flags & 0x41) !== 0) throw new Error('Encrypted ZIP entries are not supported.');

      const fileNameBytes = await readExactly(handle, position + 46, fileNameLength, 'entry name');
      let entryName;
      try {
        entryName = new TextDecoder('utf-8', { fatal: true }).decode(fileNameBytes);
      } catch {
        throw new Error('ZIP entry names must be valid UTF-8.');
      }
      const isDirectory = entryName.endsWith('/');
      const normalizedName = validateCommonZipEntry(entryName, isDirectory);
      const lowerName = normalizedName.toLowerCase();
      const segments = normalizedName.split('/');

      if (component === 'mods') {
        const allowedRoots = ['modloader/TRP', 'cleo/TRP'];
        const isUnderAllowedRoot = allowedRoots.some((root) => normalizedName.startsWith(`${root}/`) || normalizedName === root);
        const isAllowedDirectory = isDirectory && allowedRoots.some((root) =>
          normalizedName === root || root.startsWith(`${normalizedName}/`) || normalizedName.startsWith(`${root}/`));
        if (isDirectory ? !isAllowedDirectory : !isUnderAllowedRoot) {
          throw new Error('Mod ZIP entries must be under modloader/TRP/ or cleo/TRP/: ' + entryName);
        }
      }
      if (component === 'mods' && !isDirectory && (PROTECTED_GAME_FILES.has(segments.at(-1).toLowerCase())
        || segments.at(-1).toLowerCase() === 'maps.pwn')) {
        throw new Error(`Protected or unsuitable GTA/SAMP file in ${component} ZIP: ${entryName}`);
      }

      if (!isDirectory) {
        if (seenFiles.has(lowerName)) throw new Error(`Duplicate path in ZIP: ${entryName}`);
        seenFiles.add(lowerName);
        fileCount += 1;
      }

      const hostSystem = header.readUInt16LE(4) >>> 8;
      const unixFileType = (externalAttributes >>> 16) & 0xf000;
      if (hostSystem === 3 && unixFileType === 0xa000) {
        throw new Error(`Symbolic links are not allowed in ZIPs: ${entryName}`);
      }

      if (localHeaderOffset + 30 > directoryOffset) throw new Error('Invalid ZIP: local entry overlaps central directory.');
      const localHeader = await readExactly(handle, localHeaderOffset, 30, 'local file header');
      if (localHeader.readUInt32LE(0) !== 0x04034b50) throw new Error('Invalid ZIP: bad local file header.');
      const localFlags = localHeader.readUInt16LE(6);
      const localCompressionMethod = localHeader.readUInt16LE(8);
      const localNameLength = localHeader.readUInt16LE(26);
      const localExtraLength = localHeader.readUInt16LE(28);
      const localName = await readExactly(handle, localHeaderOffset + 30, localNameLength, 'local entry name');
      const dataEnd = localHeaderOffset + 30 + localNameLength + localExtraLength + compressedSize;
      const usesDataDescriptor = (flags & 0x08) !== 0;
      if (!localName.equals(fileNameBytes)
        || localFlags !== flags
        || localCompressionMethod !== compressionMethod
        || (!usesDataDescriptor
          && (localHeader.readUInt32LE(14) !== checksum
            || localHeader.readUInt32LE(18) !== compressedSize
            || localHeader.readUInt32LE(22) !== uncompressedSize))
        || dataEnd > directoryOffset) {
        throw new Error(`Invalid ZIP: inconsistent local entry ${entryName}.`);
      }
      if (![0, 8].includes(compressionMethod)) {
        throw new Error(`Unsupported compression method in ZIP: ${entryName}`);
      }
      position = entryEnd;
    }
    if (position !== directoryEnd || fileCount === 0) {
      throw new Error('ZIP must contain at least one file and a complete central directory.');
    }
  } finally {
    await handle.close();
  }
}

async function requestJson(url) {
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'thamizhan-roleplay-release-manifest' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(url, { headers });
  if (!response.ok) throw new Error(`GitHub API request failed (${response.status} ${response.statusText}).`);
  return response.json();
}

async function hashFile(filePath) {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(filePath)) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), size };
}

async function hashHostedAsset(url) {
  const headers = { 'User-Agent': 'thamizhan-roleplay-release-manifest' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(url, { headers, redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Could not read the GitHub Release asset (${response.status} ${response.statusText}).`);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), size };
}

async function readHostedJson(url) {
  const headers = { 'User-Agent': 'thamizhan-roleplay-release-manifest', Accept: 'application/json' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(url, { headers, redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Could not read the GitHub Release asset (${response.status} ${response.statusText}).`);
  const chunks = [];
  for await (const chunk of response.body) chunks.push(Buffer.from(chunk));
  const bytes = Buffer.concat(chunks);
  try {
    return { bytes, inventory: JSON.parse(bytes.toString('utf8')) };
  } catch (error) {
    throw new Error(`The client inventory sidecar is not valid JSON: ${error.message}`);
  }
}

async function resolveSafeFile(filePath) {
  if (path.isAbsolute(filePath) || path.win32.isAbsolute(filePath)
    || /^[a-zA-Z]:/.test(filePath) || filePath.split(/[\\/]+/).includes('..')) {
    throw new Error(`Unsafe asset path: ${filePath}. Use a path inside the repository without parent-directory segments.`);
  }
  const rootPath = await fs.realpath(process.cwd());
  const candidatePath = path.resolve(rootPath, filePath);
  const relativePath = path.relative(rootPath, candidatePath);
  if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error(`Unsafe asset path: ${filePath} resolves outside the repository.`);
  }
  let currentPath = rootPath;
  for (const segment of relativePath.split(path.sep)) {
    currentPath = path.join(currentPath, segment);
    const stats = await fs.lstat(currentPath);
    if (stats.isSymbolicLink()) throw new Error(`Symbolic links are not allowed for release assets: ${filePath}`);
  }
  const resolvedPath = await fs.realpath(candidatePath);
  const resolvedRelative = path.relative(rootPath, resolvedPath);
  if (resolvedRelative === '..' || resolvedRelative.startsWith(`..${path.sep}`) || path.isAbsolute(resolvedRelative)) {
    throw new Error(`Unsafe asset path: ${filePath} resolves outside the repository.`);
  }
  return resolvedPath;
}

async function buildComponent(options, logger = console) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repo)) {
    throw new Error('--repo must be in OWNER/REPOSITORY form.');
  }
  if (!COMPONENTS.has(options.component)) throw new Error('--component must be launcher, client, or mods.');
  if (!options.tag) throw new Error('Provide --tag.');
  if (options.component === 'launcher' && options.files.length === 0) {
    throw new Error('Launcher releases require at least one --file.');
  }
  if (options.component === 'mods' && options.files.length !== 1) {
    throw new Error('A mods release must use exactly one complete ZIP archive.');
  }
  if (options.component === 'client' && options.files.length > 1) {
    throw new Error('A client release must use exactly one complete ZIP archive.');
  }

  const names = options.files.map((file) => path.basename(file));
  if (new Set(names).size !== names.length) throw new Error('Each --file must have a unique basename.');
  if (options.component !== 'launcher' && names.length && !names[0].toLowerCase().endsWith('.zip')) {
    throw new Error(`A ${options.component} asset must be one complete .zip archive.`);
  }

  const localFiles = options.files.length ? await Promise.all(options.files.map(resolveSafeFile)) : [];
  if (options.component !== 'launcher' && localFiles.length) {
    const stats = await fs.stat(localFiles[0]);
    if (!stats.isFile()) throw new Error(`${localFiles[0]} is not a regular file.`);
    await validateZip(localFiles[0], options.component);
  }

  const [owner, repository] = options.repo.split('/');
  const releaseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/releases/tags/${encodeURIComponent(options.tag)}`;
  const release = await requestJson(releaseUrl);
  if (release.tag_name !== options.tag) throw new Error('GitHub returned a different release tag.');
  if (release.draft || release.prerelease) throw new Error('Only published, stable releases can be added to the production manifest.');
  if (!release.html_url || !Array.isArray(release.assets)) throw new Error('GitHub release metadata is incomplete.');
  if (options.component === 'mods' && release.assets.length !== 1) {
    throw new Error(`A ${options.component} GitHub Release must contain exactly one ZIP asset.`);
  }
  if (options.component === 'client') {
    const zipAssets = release.assets.filter((asset) => typeof asset.name === 'string' && asset.name.toLowerCase().endsWith('.zip'));
    const inventoryAssets = release.assets.filter((asset) => typeof asset.name === 'string' && asset.name.toLowerCase().endsWith('.json'));
    if (zipAssets.length !== 1) throw new Error('A client GitHub Release must contain exactly one ZIP asset.');
    if (inventoryAssets.length !== 1) throw new Error('A client GitHub Release must contain exactly one client inventory JSON sidecar.');
  }

  const assets = [];
  if (options.component === 'client' && localFiles.length === 0) {
    const asset = release.assets[0];
    if (!asset
      || typeof asset.name !== 'string'
      || !asset.name.toLowerCase().endsWith('.zip')
      || typeof asset.browser_download_url !== 'string'
      || !Number.isSafeInteger(asset.size)
      || asset.size < 0) {
      throw new Error('The client GitHub Release has incomplete or invalid asset metadata.');
    }
    if (typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
      throw new Error('The client GitHub Release asset does not provide a trustworthy SHA-256 digest.');
    }
    const sha256 = asset.digest.slice('sha256:'.length).toLowerCase();
    assets.push({ name: asset.name, url: asset.browser_download_url, size: asset.size, sha256 });
    logger.log(`Verified GitHub client metadata (${sha256}).`);
  } else {
  for (let index = 0; index < localFiles.length; index += 1) {
    const filePath = localFiles[index];
    const name = names[index];
    const asset = release.assets.find((candidate) => candidate.name === name);
    if (!asset || !asset.browser_download_url || !Number.isSafeInteger(asset.size)) {
      throw new Error(`No matching GitHub Release asset named ${name} was found.`);
    }
    if (options.component === 'client' || options.component === 'mods') {
      if (typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
        throw new Error(`${name} does not provide a trustworthy SHA-256 digest.`);
      }
      const sha256 = asset.digest.slice('sha256:'.length).toLowerCase();
      const localDigest = await hashFile(filePath);
      if (localDigest.size !== asset.size) throw new Error(`${name} size differs from the published GitHub Release asset.`);
      if (localDigest.sha256 !== sha256) throw new Error(`${name} does not match the published GitHub SHA-256 digest.`);
      assets.push({ name, url: asset.browser_download_url, size: asset.size, sha256 });
    } else {
      const localDigest = await hashFile(filePath);
      if (localDigest.size !== asset.size) throw new Error(`${name} size differs from the published GitHub Release asset.`);
      const hostedDigest = await hashHostedAsset(asset.browser_download_url);
      if (hostedDigest.size !== localDigest.size || hostedDigest.sha256 !== localDigest.sha256) {
        throw new Error(`${name} does not match the published GitHub Release asset byte-for-byte.`);
      }
      assets.push({ name, url: asset.browser_download_url, size: localDigest.size, sha256: localDigest.sha256 });
    }
    logger.log(`Verified ${name}.`);
  }
  }

  let inventory;
  if (options.component === 'client') {
    const zipAsset = assets[0];
    const inventoryAsset = release.assets.find((asset) =>
      typeof asset.name === 'string' && asset.name.toLowerCase().endsWith('.json'));
    if (!inventoryAsset
      || typeof inventoryAsset.browser_download_url !== 'string'
      || !Number.isSafeInteger(inventoryAsset.size)
      || inventoryAsset.size < 1
      || typeof inventoryAsset.digest !== 'string'
      || !/^sha256:[a-f0-9]{64}$/i.test(inventoryAsset.digest)) {
      throw new Error('The client inventory sidecar has incomplete or invalid GitHub Release metadata.');
    }
    const { bytes, inventory: inventoryJson } = await readHostedJson(inventoryAsset.browser_download_url);
    const actual = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== inventoryAsset.size
      || actual !== inventoryAsset.digest.slice('sha256:'.length).toLowerCase()) {
      throw new Error('The client inventory sidecar does not match the published GitHub size or SHA-256 digest.');
    }
    if (!inventoryJson || typeof inventoryJson !== 'object' || Array.isArray(inventoryJson)
      || inventoryJson.schemaVersion !== 1
      || inventoryJson.version !== options.tag
      || !Array.isArray(inventoryJson.files)
      || inventoryJson.files.length !== 479
      || !inventoryJson.archive
      || inventoryJson.archive.name !== zipAsset.name
      || inventoryJson.archive.size !== zipAsset.size
      || String(inventoryJson.archive.sha256).toLowerCase() !== zipAsset.sha256) {
      throw new Error('The client inventory sidecar does not describe the exact published client ZIP.');
    }
    inventory = {
      name: inventoryAsset.name,
      url: inventoryAsset.browser_download_url,
      size: inventoryAsset.size,
      sha256: inventoryAsset.digest.slice('sha256:'.length).toLowerCase(),
      fileCount: inventoryJson.files.length
    };
    logger.log(`Verified GitHub inventory sidecar (${inventory.sha256}).`);
  }

  const component = {
    version: release.tag_name,
    releaseUrl: release.html_url,
    releaseNotes: typeof release.body === 'string' ? release.body : '',
    publishedAt: release.published_at ?? null,
    assets
  };
  if (inventory) component.inventory = inventory;
  return component;
}

async function generateManifest(argv = process.argv.slice(2), logger = console) {
  const options = parseArgs(argv);
  if (options.help) {
    logger.log(usage());
    return;
  }
  if (!options.repo || !options.component || !options.tag
    || (options.component === 'launcher' && options.files.length === 0)) {
    throw new Error(`Missing required options.\n\n${usage()}`);
  }
  const outputPath = path.resolve(options.output);
  const manifest = await readManifest(outputPath);
  const component = await buildComponent(options, logger);
  manifest.components[options.component] = component;
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const temporaryPath = `${outputPath}.tmp-${process.pid}`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await fs.rename(temporaryPath, outputPath);
  logger.log(`Updated ${outputPath} for ${options.component}.`);
}

if (require.main === module) {
  generateManifest().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { buildComponent, generateManifest, readManifest, validateZip };
