#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');

const COMPONENTS = ['launcher', 'client', 'mods'];

function usage() {
  return `Usage:
  node scripts/verify-assets.js [--manifest PATH] [--component launcher|client|mods]

Options:
  --manifest   Manifest path (default: manifests/latest.json)
  --component  Verify one component (default: all configured components)
  --help       Show this help`;
}

function parseArgs(argv) {
  const options = { manifest: 'manifests/latest.json' };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === '--help') {
      options.help = true;
      continue;
    }
    if (!['--manifest', '--component'].includes(option)) throw new Error(`Unknown option: ${option}`);
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${option}`);
    index += 1;
    options[option.slice(2)] = value;
  }
  return options;
}

async function hashUrl(url) {
  const headers = { 'User-Agent': 'thamizhan-roleplay-release-verifier' };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const response = await fetch(url, { headers, redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status} ${response.statusText}).`);
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    hash.update(chunk);
  }
  return { sha256: hash.digest('hex'), size };
}

function validateAsset(asset, componentName) {
  if (!asset || typeof asset.name !== 'string' || typeof asset.url !== 'string') {
    throw new Error(`${componentName} contains an incomplete asset entry.`);
  }
  if (!Number.isSafeInteger(asset.size) || asset.size < 0
    || !/^[a-f0-9]{64}$/i.test(asset.sha256 ?? '')) {
    throw new Error(`${componentName}/${asset.name} has an invalid size or SHA-256 value.`);
  }
  let url;
  try {
    url = new URL(asset.url);
  } catch {
    throw new Error(`${componentName}/${asset.name} has an invalid asset URL.`);
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com'
    || !url.pathname.includes('/releases/download/')) {
    throw new Error(`${componentName}/${asset.name} is not a GitHub Release asset URL.`);
  }
  if (componentName !== 'launcher' && !asset.name.toLowerCase().endsWith('.zip')) {
    throw new Error(`${componentName}/${asset.name} must be a .zip archive.`);
  }
}

function validateInventory(inventory, componentName) {
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)
    || typeof inventory.name !== 'string'
    || !inventory.name.toLowerCase().endsWith('.json')
    || typeof inventory.url !== 'string'
    || !Number.isSafeInteger(inventory.size)
    || inventory.size < 1
    || inventory.size > 8 * 1024 * 1024
    || !/^[a-f0-9]{64}$/i.test(inventory.sha256 ?? '')
    || !Number.isSafeInteger(inventory.fileCount)
    || inventory.fileCount !== 479) {
    throw new Error(`${componentName} inventory sidecar metadata is invalid.`);
  }
  let url;
  try {
    url = new URL(inventory.url);
  } catch {
    throw new Error(`${componentName} inventory sidecar has an invalid URL.`);
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com'
    || !url.pathname.includes('/releases/download/')) {
    throw new Error(`${componentName} inventory sidecar is not a GitHub Release asset URL.`);
  }
}

async function verifyManifest(manifest, options = {}, logger = console) {
  if (manifest.schemaVersion !== 2
    || !manifest.components
    || typeof manifest.components !== 'object'
    || Array.isArray(manifest.components)) {
    throw new Error('Manifest has an unsupported structure.');
  }
  const componentKeys = Object.keys(manifest.components);
  if (componentKeys.length !== COMPONENTS.length
    || COMPONENTS.some((key) => !Object.hasOwn(manifest.components, key))
    || componentKeys.some((key) => !COMPONENTS.includes(key))) {
    throw new Error('Manifest must contain exactly launcher, client, and mods components.');
  }
  if (options.component && !COMPONENTS.includes(options.component)) {
    throw new Error('--component must be launcher, client, or mods.');
  }

  const selections = options.component ? [options.component] : COMPONENTS;
  let count = 0;
  for (const componentName of selections) {
    const component = manifest.components[componentName];
    if (component === null || component === undefined) continue;
    if (!component || typeof component.version !== 'string' || !component.version
      || typeof component.releaseUrl !== 'string'
      || !component.releaseUrl.startsWith('https://github.com/')
      || typeof component.releaseNotes !== 'string'
      || (component.publishedAt !== null && typeof component.publishedAt !== 'string')
      || !Array.isArray(component.assets)
      || component.assets.length === 0) {
      throw new Error(`${componentName} release entry is malformed.`);
    }
    if (componentName !== 'launcher' && component.assets.length !== 1) {
      throw new Error(`${componentName} must contain exactly one ZIP asset.`);
    }
    for (const asset of component.assets) {
      validateAsset(asset, componentName);
      const actual = await hashUrl(asset.url);
      if (actual.size !== asset.size || actual.sha256.toLowerCase() !== asset.sha256.toLowerCase()) {
        throw new Error(`${componentName}/${asset.name} failed size or SHA-256 verification.`);
      }
      count += 1;
      logger.log(`Verified ${componentName}/${asset.name} (${actual.sha256}).`);
    }
    if (componentName === 'client') {
      if (!Object.hasOwn(component, 'inventory') || component.inventory === null) {
        throw new Error('client is missing its inventory sidecar metadata.');
      }
      validateInventory(component.inventory, componentName);
      const actual = await hashUrl(component.inventory.url);
      if (actual.size !== component.inventory.size
        || actual.sha256.toLowerCase() !== component.inventory.sha256.toLowerCase()) {
        throw new Error(`client/${component.inventory.name} failed size or SHA-256 verification.`);
      }
      let inventoryJson;
      try {
        const response = await fetch(component.inventory.url);
        inventoryJson = await response.json();
      } catch (error) {
        throw new Error(`Could not validate client inventory sidecar: ${error.message}`);
      }
      if (!inventoryJson || inventoryJson.schemaVersion !== 1
        || inventoryJson.version !== component.version
        || !Array.isArray(inventoryJson.files)
        || inventoryJson.files.length !== component.inventory.fileCount) {
        throw new Error('client inventory sidecar JSON has an invalid schema or file count.');
      }
      const zip = component.assets[0];
      if (!inventoryJson.archive
        || inventoryJson.archive.name !== zip.name
        || inventoryJson.archive.size !== zip.size
        || String(inventoryJson.archive.sha256).toLowerCase() !== zip.sha256.toLowerCase()) {
        throw new Error('client inventory sidecar does not describe the exact published client ZIP.');
      }
      count += 1;
      logger.log(`Verified client/${component.inventory.name} (${actual.sha256}).`);
    }
  }
  if (count === 0) throw new Error('No configured release assets were found to verify.');
  logger.log(`Verified ${count} release asset(s).`);
}

async function verifyAssets(argv = process.argv.slice(2), logger = console) {
  const options = parseArgs(argv);
  if (options.help) {
    logger.log(usage());
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(options.manifest, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read manifest: ${error.message}`);
  }
  await verifyManifest(manifest, options, logger);
}

if (require.main === module) {
  verifyAssets().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { verifyAssets, verifyManifest };
