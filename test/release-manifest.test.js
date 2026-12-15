'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { generateManifest, readManifest, validateZip } = require('../scripts/generate-manifest.js');
const { verifyManifest } = require('../scripts/verify-assets.js');

const silentLogger = { log() {} };

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(process.cwd(), '.release-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c ^= byte;
    for (let bit = 0; bit < 8; bit += 1) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeZip(entries) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const bytes = Buffer.from(entry.bytes ?? '');
    const checksum = crc32(bytes);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt32LE(checksum, 14);
    lh.writeUInt32LE(bytes.length, 18);
    lh.writeUInt32LE(bytes.length, 22);
    lh.writeUInt16LE(name.length, 26);
    local.push(lh, name, bytes);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(entry.symlink ? 0x0314 : 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt32LE(checksum, 16);
    ch.writeUInt32LE(bytes.length, 20);
    ch.writeUInt32LE(bytes.length, 24);
    ch.writeUInt16LE(name.length, 28);
    if (entry.symlink) ch.writeUInt32LE(0xa0000000, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, name);
    offset += lh.length + name.length + bytes.length;
  }
  const centralOffset = offset;
  const centralSize = central.reduce((sum, record) => sum + record.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function makeRelease(tag, assets, extra = {}) {
  return {
    tag_name: tag,
    draft: extra.draft ?? false,
    prerelease: extra.prerelease ?? false,
    html_url: `https://github.com/test-owner/test-repo/releases/tag/${encodeURIComponent(tag)}`,
    published_at: extra.publishedAt ?? '2026-01-02T03:04:05Z',
    body: extra.body ?? `Notes for ${tag}`,
    assets: assets.map(({ name, bytes }) => ({
      name,
      size: bytes.length,
      browser_download_url: `https://github.com/test-owner/test-repo/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`,
      digest: `sha256:${sha256(bytes)}`
    }))
  };
}

function mockGitHub(t, releases, overrides = new Map()) {
  const releasesByUrl = new Map();
  const assetsByUrl = new Map();
  for (const { release, files } of releases) {
    releasesByUrl.set(
      `https://api.github.com/repos/test-owner/test-repo/releases/tags/${encodeURIComponent(release.tag_name)}`,
      release
    );
    for (const file of files) {
      const asset = release.assets.find((candidate) => candidate.name === file.name);
      assetsByUrl.set(asset.browser_download_url, Buffer.from(overrides.get(asset.browser_download_url) ?? file.bytes));
    }
  }
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    if (releasesByUrl.has(url)) {
      return new Response(JSON.stringify(releasesByUrl.get(url)), { status: 200 });
    }
    if (assetsByUrl.has(url)) return new Response(assetsByUrl.get(url), { status: 200 });
    throw new Error(`Unexpected mocked request: ${url}`);
  });
}

function args(component, tag, file, output) {
  const result = [
    '--repo', 'test-owner/test-repo',
    '--component', component,
    '--tag', tag
  ];
  if (file) result.push('--file', path.relative(process.cwd(), file));
  result.push('--output', path.relative(process.cwd(), output));
  return result;
}

function makeInventory(tag, zipAsset, fileCount = 479) {
  const archiveSha256 = zipAsset.digest
    ? zipAsset.digest.slice('sha256:'.length)
    : sha256(Buffer.from('client'));
  return {
    schemaVersion: 1,
    version: tag,
    archive: {
      name: zipAsset.name,
      size: zipAsset.size,
      sha256: archiveSha256
    },
    files: Array.from({ length: fileCount }, (_, index) => ({
      path: `file-${index}.txt`,
      size: 1,
      sha256: '0'.repeat(64)
    }))
  };
}

test('empty manifest uses schema 2 with launcher, client, and mods', async (t) => {
  const dir = await makeTempDir(t);
  const output = path.join(dir, 'latest.json');
  const manifest = await readManifest(output);
  assert.deepEqual(manifest, {
    schemaVersion: 2,
    components: { launcher: null, client: null, mods: null }
  });
});

test('launcher supports multiple assets and preserves component entries', async (t) => {
  const dir = await makeTempDir(t);
  const setup = Buffer.from('setup');
  const setupFile = path.join(dir, 'Launcher.exe');
  await fs.writeFile(setupFile, setup);
  const output = path.join(dir, 'latest.json');
  const release = makeRelease('launcher-v1', [{ name: 'Launcher.exe', bytes: setup }]);
  mockGitHub(t, [{ release, files: [{ name: 'Launcher.exe', bytes: setup }] }]);

  await generateManifest(args('launcher', 'launcher-v1', setupFile, output), silentLogger);
  const manifest = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.components.launcher.assets.length, 1);
  assert.equal(manifest.components.client, null);
  assert.equal(manifest.components.mods, null);
});

test('client registers exact GitHub metadata without a local ZIP and preserves existing components', async (t) => {
  const dir = await makeTempDir(t);
  const output = path.join(dir, 'latest.json');
  await fs.writeFile(output, JSON.stringify({
    schemaVersion: 2,
    components: {
      launcher: { version: 'launcher-v1', releaseUrl: 'https://github.com/x/y/releases/tag/launcher-v1', releaseNotes: '', publishedAt: null, assets: [{ name: 'launcher.exe', url: 'https://github.com/x/y/releases/download/launcher-v1/launcher.exe', size: 1, sha256: '0'.repeat(64) }] },
      client: null,
      mods: { version: 'mods-v1', releaseUrl: 'https://github.com/x/y/releases/tag/mods-v1', releaseNotes: '', publishedAt: null, assets: [{ name: 'mods.zip', url: 'https://github.com/x/y/releases/download/mods-v1/mods.zip', size: 1, sha256: '1'.repeat(64) }] }
    }
  }));
  const release = makeRelease('trp-game-pack-v1.0.0', [], {
    body: '',
    publishedAt: '2026-12-13T16:35:17Z'
  });
  release.assets = [{
    name: 'Thamizhan.Roleplay.v2.No-Mod.zip',
    size: 1119008484,
    browser_download_url: 'https://github.com/test-owner/test-repo/releases/download/trp-game-pack-v1.0.0/Thamizhan.Roleplay.v2.No-Mod.zip',
    digest: 'sha256:104b96d8c7c75c2319163ed18b3d82043eac4376a0378c85087edc3a784278a4'
  }];
  const inventoryJson = makeInventory('trp-game-pack-v1.0.0', release.assets[0]);
  const inventoryBytes = Buffer.from(JSON.stringify(inventoryJson));
  release.assets.push({
    name: 'client-inventory-v1.0.0.json',
    size: inventoryBytes.length,
    browser_download_url: 'https://github.com/test-owner/test-repo/releases/download/trp-game-pack-v1.0.0/client-inventory-v1.0.0.json',
    digest: `sha256:${sha256(inventoryBytes)}`
  });
  release.html_url = 'https://github.com/Xexe1445/Thamizhan-Roleplay-v2-Reforged-Downloads/releases/tag/trp-game-pack-v1.0.0';
  mockGitHub(t, [{ release, files: [
    { name: 'client-inventory-v1.0.0.json', bytes: inventoryBytes }
  ] }]);

  await generateManifest(args('client', 'trp-game-pack-v1.0.0', null, output), silentLogger);
  const manifest = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(manifest.components.launcher.version, 'launcher-v1');
  assert.equal(manifest.components.mods.version, 'mods-v1');
  assert.deepEqual(manifest.components.client, {
    version: 'trp-game-pack-v1.0.0',
    releaseUrl: release.html_url,
    releaseNotes: '',
    publishedAt: '2026-12-13T16:35:17Z',
    assets: [{
      name: 'Thamizhan.Roleplay.v2.No-Mod.zip',
      url: release.assets[0].browser_download_url,
      size: 1119008484,
      sha256: '104b96d8c7c75c2319163ed18b3d82043eac4376a0378c85087edc3a784278a4'
    }],
    inventory: {
      name: 'client-inventory-v1.0.0.json',
      url: release.assets[1].browser_download_url,
      size: inventoryBytes.length,
      sha256: sha256(inventoryBytes),
      fileCount: 479
    }
  });
});

test('client rejects missing GitHub digest and multiple or non-ZIP release assets', async (t) => {
  const dir = await makeTempDir(t);
  const output = path.join(dir, 'latest.json');
  const releaseWithoutDigest = makeRelease('client-v1', [{
    name: 'client.zip',
    bytes: Buffer.from('client')
  }]);
  delete releaseWithoutDigest.assets[0].digest;
  const inventoryBytes = Buffer.from(JSON.stringify(makeInventory('client-v1', releaseWithoutDigest.assets[0])));
  releaseWithoutDigest.assets.push({
    name: 'client-inventory-v1.json',
    size: inventoryBytes.length,
    browser_download_url: 'https://github.com/test-owner/test-repo/releases/download/client-v1/client-inventory-v1.json',
    digest: `sha256:${sha256(inventoryBytes)}`
  });
  mockGitHub(t, [{ release: releaseWithoutDigest, files: [{ name: 'client-inventory-v1.json', bytes: inventoryBytes }] }]);
  await assert.rejects(
    generateManifest(args('client', 'client-v1', null, output), silentLogger),
    /trustworthy SHA-256 digest/
  );

  const badRelease = makeRelease('client-v1-bad', [
    { name: 'client.zip', bytes: Buffer.from('client') },
    { name: 'extra.zip', bytes: Buffer.from('extra') }
  ]);
  mockGitHub(t, [{ release: badRelease, files: [] }]);
  await assert.rejects(
    generateManifest(args('client', 'client-v1-bad', null, output), silentLogger),
    /exactly one ZIP asset/
  );
});

test('client permits a benign one-file ZIP only for later audited rights approval', async (t) => {
  const dir = await makeTempDir(t);
  const bytes = makeZip([{ name: 'TRP/launcher-readme.txt', bytes: Buffer.from('TRP package') }]);
  const file = path.join(dir, 'Thamizhan.Roleplay.v2.No-Mod.zip');
  await fs.writeFile(file, bytes);
  await validateZip(file, 'client');
  assert.equal((await fs.stat(file)).size, bytes.length);
});

test('mods require exactly one ZIP under modloader/TRP or cleo/TRP', async (t) => {
  const dir = await makeTempDir(t);
  const good = makeZip([
    { name: 'modloader/TRP/example.txd', bytes: Buffer.from('txd') },
    { name: 'cleo/TRP/example.cs', bytes: Buffer.from('cs') }
  ]);
  const goodFile = path.join(dir, 'mods.zip');
  await fs.writeFile(goodFile, good);
  await validateZip(goodFile, 'mods');

  const bad = makeZip([{ name: 'data/example.cs', bytes: Buffer.from('cs') }]);
  const badFile = path.join(dir, 'bad.zip');
  await fs.writeFile(badFile, bad);
  await assert.rejects(validateZip(badFile, 'mods'), /must be under modloader\/TRP\/ or cleo\/TRP\//);
});

test('mods generation preserves launcher and client entries', async (t) => {
  const dir = await makeTempDir(t);
  const output = path.join(dir, 'latest.json');
  await fs.writeFile(output, JSON.stringify({
    schemaVersion: 2,
    components: {
      launcher: { version: 'l', releaseUrl: 'https://github.com/x/y/releases/tag/l', releaseNotes: '', publishedAt: null, assets: [{ name: 'l.exe', url: 'https://github.com/x/y/releases/download/l/l.exe', size: 1, sha256: '0'.repeat(64) }] },
      client: { version: 'c', releaseUrl: 'https://github.com/x/y/releases/tag/c', releaseNotes: '', publishedAt: null, assets: [{ name: 'c.zip', url: 'https://github.com/x/y/releases/download/c/c.zip', size: 1, sha256: '1'.repeat(64) }] },
      mods: null
    }
  }));
  const bytes = makeZip([{ name: 'modloader/TRP/mod.txd', bytes: Buffer.from('mod') }]);
  const file = path.join(dir, 'mods.zip');
  await fs.writeFile(file, bytes);
  const release = makeRelease('mods-v1', [{ name: 'mods.zip', bytes }]);
  mockGitHub(t, [{ release, files: [{ name: 'mods.zip', bytes }] }]);

  await generateManifest(args('mods', 'mods-v1', file, output), silentLogger);
  const manifest = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(manifest.components.launcher.version, 'l');
  assert.equal(manifest.components.client.version, 'c');
  assert.equal(manifest.components.mods.version, 'mods-v1');
});

test('rejects malformed archives, unsafe paths, duplicate entries, and symlinks', async (t) => {
  const dir = await makeTempDir(t);
  const invalid = path.join(dir, 'invalid.zip');
  await fs.writeFile(invalid, Buffer.from('not a zip'));
  await assert.rejects(validateZip(invalid, 'client'), /not a valid ZIP/);

  for (const name of ['../escape.txt', '/absolute.txt', 'C:/drive.txt', 'dir\\\\escape.txt']) {
    const file = path.join(dir, `${name.replaceAll(/[^a-z]/gi, '')}.zip`);
    await fs.writeFile(file, makeZip([{ name, bytes: Buffer.from('x') }]));
    await assert.rejects(validateZip(file, 'client'), /Unsafe path/);
  }

  const duplicate = path.join(dir, 'duplicate.zip');
  await fs.writeFile(duplicate, makeZip([
    { name: 'TRP/a.txt', bytes: Buffer.from('1') },
    { name: 'TRP/a.txt', bytes: Buffer.from('2') }
  ]));
  await assert.rejects(validateZip(duplicate, 'client'), /Duplicate path/);

  const symlink = path.join(dir, 'symlink.zip');
  await fs.writeFile(symlink, makeZip([
    { name: 'TRP/link.txt', bytes: Buffer.from('target'), symlink: true }
  ]));
  await assert.rejects(validateZip(symlink, 'client'), /Symbolic links are not allowed/);
});

test('rejects draft and prerelease releases before writing a manifest', async (t) => {
  const dir = await makeTempDir(t);
  const output = path.join(dir, 'latest.json');
  const file = path.join(dir, 'launcher.exe');
  await fs.writeFile(file, Buffer.from('launcher'));

  const draft = makeRelease('draft-v1',
    [{ name: 'launcher.exe', bytes: Buffer.from('launcher') }], { draft: true });
  const prerelease = makeRelease('pre-v1',
    [{ name: 'launcher.exe', bytes: Buffer.from('launcher') }], { prerelease: true });
  mockGitHub(t, [
    { release: draft, files: [{ name: 'launcher.exe', bytes: Buffer.from('launcher') }] },
    { release: prerelease, files: [{ name: 'launcher.exe', bytes: Buffer.from('launcher') }] }
  ]);
  for (const release of [draft, prerelease]) {
    await assert.rejects(
      generateManifest(args('launcher', release.tag_name, file, output), silentLogger),
      /Only published, stable releases/
    );
  }
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
});

test('verifier enforces schema 2, ZIP counts, size, hash, and URLs', async (t) => {
  const bytes = Buffer.from('asset');
  const url = 'https://github.com/test-owner/test-repo/releases/download/v1/client.zip';
  const inventoryUrl = 'https://github.com/test-owner/test-repo/releases/download/v1/client-inventory-v1.json';
  const inventoryJson = {
    schemaVersion: 1,
    version: 'v1',
    archive: { name: 'client.zip', size: bytes.length, sha256: sha256(bytes) },
    files: Array.from({ length: 479 }, (_, index) => ({
      path: `file-${index}.txt`,
      size: 1,
      sha256: '0'.repeat(64)
    }))
  };
  const inventoryBytes = Buffer.from(JSON.stringify(inventoryJson));
  const base = {
    schemaVersion: 2,
    components: {
      launcher: null,
      client: {
        version: 'v1',
        releaseUrl: 'https://github.com/test-owner/test-repo/releases/tag/v1',
        releaseNotes: '',
        publishedAt: null,
        assets: [{ name: 'client.zip', url, size: bytes.length, sha256: sha256(bytes) }],
        inventory: {
          name: 'client-inventory-v1.json',
          url: inventoryUrl,
          size: inventoryBytes.length,
          sha256: sha256(inventoryBytes),
          fileCount: 479
        }
      },
      mods: null
    }
  };
  t.mock.method(globalThis, 'fetch', async (input) => {
    const requested = String(input);
    return new Response(requested === inventoryUrl ? inventoryBytes : bytes, { status: 200 });
  });
  await verifyManifest(base, {}, silentLogger);
  await assert.rejects(verifyManifest({
    ...base,
    components: {
      launcher: null,
      client: { ...base.components.client, inventory: null },
      mods: null
    }
  }, {}, silentLogger), /missing its inventory sidecar/);
  await assert.rejects(verifyManifest({
    ...base,
    components: {
      ...base.components,
      client: {
        ...base.components.client,
        inventory: { ...base.components.client.inventory, url: 'https://example.com/client-inventory-v1.json' }
      }
    }
  }, {}, silentLogger), /not a GitHub Release asset URL/);
  await assert.rejects(verifyManifest({
    ...base,
    components: {
      ...base.components,
      client: {
        ...base.components.client,
        inventory: { ...base.components.client.inventory, size: inventoryBytes.length + 1 }
      }
    }
  }, {}, silentLogger), /failed size or SHA-256/);
  await assert.rejects(verifyManifest({
    ...base,
    components: {
      ...base.components,
      client: {
        ...base.components.client,
        inventory: { ...base.components.client.inventory, sha256: '0'.repeat(64) }
      }
    }
  }, {}, silentLogger), /failed size or SHA-256/);

  await assert.rejects(verifyManifest({ ...base, schemaVersion: 1 }, {}, silentLogger), /unsupported structure/);
  await assert.rejects(verifyManifest({
    schemaVersion: 2,
    components: {
      launcher: null,
      client: { ...base.components.client, assets: [{ ...base.components.client.assets[0], name: 'client.exe' }] },
      mods: null
    }
  }, {}, silentLogger), /must be a .zip archive/);
  await assert.rejects(verifyManifest({
    schemaVersion: 2,
    components: {
      launcher: null,
      client: { ...base.components.client, assets: [
        base.components.client.assets[0],
        { ...base.components.client.assets[0], name: 'second.zip' }
      ] },
      mods: null
    }
  }, {}, silentLogger), /exactly one ZIP asset/);
});

test('verifier rejects hash mismatch and unsuitable asset URLs', async (t) => {
  const bytes = Buffer.from('actual');
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes, { status: 200 }));
  const wrongHash = {
    schemaVersion: 2,
    components: {
      launcher: null,
      client: {
        version: 'v1',
        releaseUrl: 'https://github.com/x/y/releases/tag/v1',
        releaseNotes: '',
        publishedAt: null,
        assets: [{ name: 'client.zip', url: 'https://github.com/x/y/releases/download/v1/client.zip', size: bytes.length, sha256: '0'.repeat(64) }]
      },
      mods: null
    }
  };
  await assert.rejects(verifyManifest(wrongHash, {}, silentLogger), /failed size or SHA-256/);

  const badUrl = JSON.parse(JSON.stringify(wrongHash));
  badUrl.components.client.assets[0].url = 'https://example.com/client.zip';
  badUrl.components.client.assets[0].sha256 = sha256(bytes);
  await assert.rejects(verifyManifest(badUrl, {}, silentLogger), /not a GitHub Release asset URL/);
});
