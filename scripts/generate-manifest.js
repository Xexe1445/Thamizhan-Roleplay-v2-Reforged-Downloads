#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');

const COMPONENTS = {
  launcher: 'launcher',
  'game-pack': 'gamePack'
};

function usage() {
  return `Usage:
  node scripts/generate-manifest.js --repo OWNER/REPOSITORY --component launcher|game-pack --tag RELEASE_TAG --file PATH [--file PATH ...] [--output PATH]

Options:
  --repo       GitHub repository containing the published release
  --component  Component to update (launcher or game-pack)
  --tag        Exact tag of a published, stable GitHub Release
  --file       Local release asset; repeat for each asset in the component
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
    if (!value || value.startsWith('--')) {
      throw new Error(`Missing value for ${option}`);
    }
    index += 1;
    if (option === '--file') {
      options.files.push(value);
    } else {
      options[option.slice(2)] = value;
    }
  }
  return options;
}

function emptyManifest() {
  return { schemaVersion: 1, components: { launcher: null, gamePack: null } };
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
      && /^[a-f0-9]{64}$/i.test(asset.sha256 ?? ''));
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
  if (!isRecord(manifest) || manifest.schemaVersion !== 1 || !isRecord(manifest.components)) {
    throw new Error('Existing manifest has an unsupported structure; refusing to overwrite it.');
  }
  for (const [key, component] of Object.entries(manifest.components)) {
    if (!['launcher', 'gamePack'].includes(key) || (component !== null && !isComponentEntry(component))) {
      throw new Error('Existing manifest has an unsupported structure; refusing to overwrite it.');
    }
  }
  return {
    ...manifest,
    components: {
      launcher: manifest.components.launcher ?? null,
      gamePack: manifest.components.gamePack ?? null
    }
  };
}

async function requestJson(url) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'thamizhan-roleplay-release-manifest'
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;

  const response = await fetch(url, { headers });
  if (!response.ok) {
    throw new Error(`GitHub API request failed (${response.status} ${response.statusText}).`);
  }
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
  if (!response.ok || !response.body) {
    throw new Error(`Could not read the GitHub Release asset (${response.status} ${response.statusText}).`);
  }
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), size };
}

async function resolveSafeFile(filePath) {
  if (path.isAbsolute(filePath) || path.win32.isAbsolute(filePath) || filePath.split(/[\\/]+/).includes('..')) {
    throw new Error(`Unsafe asset path: ${filePath}. Use a path inside the repository without parent-directory segments.`);
  }
  const rootPath = await fs.realpath(process.cwd());
  const resolvedPath = await fs.realpath(path.resolve(rootPath, filePath));
  const relativePath = path.relative(rootPath, resolvedPath);
  if (relativePath === '..' || relativePath.startsWith(`..${path.sep}`) || path.isAbsolute(relativePath)) {
    throw new Error(`Unsafe asset path: ${filePath} resolves outside the repository.`);
  }
  return resolvedPath;
}

async function buildComponent(options, logger = console) {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(options.repo)) {
    throw new Error('--repo must be in OWNER/REPOSITORY form.');
  }
  if (!Object.hasOwn(COMPONENTS, options.component)) {
    throw new Error('--component must be launcher or game-pack.');
  }
  if (!options.tag || !options.files.length) {
    throw new Error('Provide --tag and at least one --file.');
  }

  const key = COMPONENTS[options.component];
  const names = options.files.map((file) => path.basename(file));
  if (new Set(names).size !== names.length) {
    throw new Error('Each --file must have a unique basename.');
  }
  if (key === 'gamePack' && names.some((name) => name.toLowerCase() === 'maps.pwn')) {
    throw new Error('maps.pwn is not a player game installation package.');
  }
  const localFiles = await Promise.all(options.files.map(resolveSafeFile));

  const [owner, repository] = options.repo.split('/');
  const releaseUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/releases/tags/${encodeURIComponent(options.tag)}`;
  const release = await requestJson(releaseUrl);
  if (release.tag_name !== options.tag) throw new Error('GitHub returned a different release tag.');
  if (release.draft || release.prerelease) throw new Error('Only published, stable releases can be added to the production manifest.');
  if (!release.html_url || !Array.isArray(release.assets)) throw new Error('GitHub release metadata is incomplete.');

  const assets = [];
  for (let index = 0; index < localFiles.length; index += 1) {
    const filePath = localFiles[index];
    const name = names[index];
    const localStat = await fs.stat(filePath);
    if (!localStat.isFile()) throw new Error(`${filePath} is not a regular file.`);

    const asset = release.assets.find((candidate) => candidate.name === name);
    if (!asset || !asset.browser_download_url || !Number.isSafeInteger(asset.size)) {
      throw new Error(`No matching GitHub Release asset named ${name} was found.`);
    }
    const localDigest = await hashFile(filePath);
    if (localDigest.size !== asset.size) {
      throw new Error(`${name} size differs from the published GitHub Release asset.`);
    }
    const hostedDigest = await hashHostedAsset(asset.browser_download_url);
    if (hostedDigest.size !== localDigest.size || hostedDigest.sha256 !== localDigest.sha256) {
      throw new Error(`${name} does not match the published GitHub Release asset byte-for-byte.`);
    }
    assets.push({
      name,
      url: asset.browser_download_url,
      size: localDigest.size,
      sha256: localDigest.sha256
    });
    logger.log(`Verified ${name} (${localDigest.sha256}).`);
  }

  return {
    version: release.tag_name,
    releaseUrl: release.html_url,
    releaseNotes: typeof release.body === 'string' ? release.body : '',
    publishedAt: release.published_at ?? null,
    assets
  };
}

async function generateManifest(argv = process.argv.slice(2), logger = console) {
  const options = parseArgs(argv);
  if (options.help) {
    logger.log(usage());
    return;
  }
  if (!options.repo || !options.component || !options.tag || options.files.length === 0) {
    throw new Error(`Missing required options.\n\n${usage()}`);
  }

  const outputPath = path.resolve(options.output);
  const manifest = await readManifest(outputPath);
  const component = await buildComponent(options, logger);
  manifest.components[COMPONENTS[options.component]] = component;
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

module.exports = { buildComponent, generateManifest, readManifest };