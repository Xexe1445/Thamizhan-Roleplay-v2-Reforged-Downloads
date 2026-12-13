'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { test } = require('node:test');
const { generateManifest } = require('../scripts/generate-manifest.js');
const { verifyManifest } = require('../scripts/verify-assets.js');

const silentLogger = { log() {} };

async function makeTempDir(t) {
  const tempDir = await fs.mkdtemp(path.join(process.cwd(), '.release-test-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  return tempDir;
}

function relativePath(filePath) {
  return path.relative(process.cwd(), filePath);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeRelease(tag, assetFiles, body = `Notes for ${tag}`) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    html_url: `https://github.com/test-owner/test-repo/releases/tag/${encodeURIComponent(tag)}`,
    published_at: '2026-01-02T03:04:05Z',
    body,
    assets: assetFiles.map(({ name, bytes }) => ({
      name,
      size: bytes.length,
      browser_download_url: `https://github.com/test-owner/test-repo/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`
    }))
  };
}

function mockGitHub(t, releases) {
  const releaseByApiUrl = new Map();
  const assetByUrl = new Map();
  for (const { release, assetFiles } of releases) {
    releaseByApiUrl.set(
      `https://api.github.com/repos/test-owner/test-repo/releases/tags/${encodeURIComponent(release.tag_name)}`,
      release
    );
    for (const file of assetFiles) {
      const asset = release.assets.find((candidate) => candidate.name === file.name);
      assetByUrl.set(asset.browser_download_url, Buffer.from(file.bytes));
    }
  }

  const requests = [];
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = String(input);
    requests.push(url);
    if (releaseByApiUrl.has(url)) {
      return new Response(JSON.stringify(releaseByApiUrl.get(url)), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    if (assetByUrl.has(url)) return new Response(assetByUrl.get(url), { status: 200 });
    throw new Error(`Unexpected mocked request: ${url}`);
  });
  return requests;
}

function generateArgs({ component, tag, file, output }) {
  return [
    '--repo', 'test-owner/test-repo',
    '--component', component,
    '--tag', tag,
    '--file', file,
    '--output', output
  ];
}

test('generates a launcher manifest from a matching published release asset', async (t) => {
  const tempDir = await makeTempDir(t);
  const bytes = Buffer.from('launcher package test bytes');
  const assetFiles = [{ name: 'launcher.zip', bytes }];
  const release = makeRelease('launcher-v2.4.0', assetFiles, 'Launcher release notes');
  mockGitHub(t, [{ release, assetFiles }]);
  const localFile = path.join(tempDir, 'launcher.zip');
  const output = path.join(tempDir, 'latest.json');
  await fs.writeFile(localFile, bytes);

  await generateManifest(generateArgs({
    component: 'launcher',
    tag: release.tag_name,
    file: relativePath(localFile),
    output: relativePath(output)
  }), silentLogger);

  const manifest = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(manifest.components.launcher.version, release.tag_name);
  assert.equal(manifest.components.launcher.releaseNotes, 'Launcher release notes');
  assert.equal(manifest.components.launcher.assets[0].url, release.assets[0].browser_download_url);
  assert.equal(manifest.components.launcher.assets[0].sha256, sha256(bytes));
  assert.equal(manifest.components.gamePack, null);
});

test('generates a separate game-pack entry while preserving the launcher entry', async (t) => {
  const tempDir = await makeTempDir(t);
  const launcherBytes = Buffer.from('launcher bytes');
  const gamePackBytes = Buffer.from('player game-pack bytes');
  const launcherFiles = [{ name: 'launcher.zip', bytes: launcherBytes }];
  const gamePackFiles = [{ name: 'client-pack.zip', bytes: gamePackBytes }];
  const launcherRelease = makeRelease('launcher-v3', launcherFiles);
  const gamePackRelease = makeRelease('game-pack-v8', gamePackFiles, 'Game-pack notes');
  mockGitHub(t, [
    { release: launcherRelease, assetFiles: launcherFiles },
    { release: gamePackRelease, assetFiles: gamePackFiles }
  ]);
  const launcherFile = path.join(tempDir, 'launcher.zip');
  const gamePackFile = path.join(tempDir, 'client-pack.zip');
  const output = path.join(tempDir, 'latest.json');
  await fs.writeFile(launcherFile, launcherBytes);
  await fs.writeFile(gamePackFile, gamePackBytes);

  await generateManifest(generateArgs({
    component: 'launcher', tag: launcherRelease.tag_name,
    file: relativePath(launcherFile), output: relativePath(output)
  }), silentLogger);
  await generateManifest(generateArgs({
    component: 'game-pack', tag: gamePackRelease.tag_name,
    file: relativePath(gamePackFile), output: relativePath(output)
  }), silentLogger);

  const manifest = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(manifest.components.launcher.version, launcherRelease.tag_name);
  assert.equal(manifest.components.gamePack.version, gamePackRelease.tag_name);
  assert.equal(manifest.components.gamePack.releaseNotes, 'Game-pack notes');
  assert.equal(manifest.components.gamePack.assets[0].sha256, sha256(gamePackBytes));
});

test('rejects an incorrect SHA-256 during asset verification', async (t) => {
  const bytes = Buffer.from('asset with a valid hosted digest');
  const assetUrl = 'https://github.com/test-owner/test-repo/releases/download/v1/asset.zip';
  t.mock.method(globalThis, 'fetch', async (input) => {
    assert.equal(String(input), assetUrl);
    return new Response(bytes, { status: 200 });
  });
  const actualHash = sha256(bytes);
  const incorrectHash = `${actualHash[0] === '0' ? '1' : '0'}${actualHash.slice(1)}`;
  const manifest = {
    schemaVersion: 1,
    components: {
      launcher: {
        version: 'v1',
        assets: [{ name: 'asset.zip', url: assetUrl, size: bytes.length, sha256: incorrectHash }]
      },
      gamePack: null
    }
  };

  await assert.rejects(verifyManifest(manifest, {}, silentLogger), /failed size or SHA-256 verification/);
});

test('rejects a local file that is not attached to the GitHub release', async (t) => {
  const tempDir = await makeTempDir(t);
  const bytes = Buffer.from('not attached');
  const release = makeRelease('launcher-v1', []);
  const requests = mockGitHub(t, [{ release, assetFiles: [] }]);
  const localFile = path.join(tempDir, 'missing.zip');
  const output = path.join(tempDir, 'latest.json');
  await fs.writeFile(localFile, bytes);

  await assert.rejects(generateManifest(generateArgs({
    component: 'launcher', tag: release.tag_name,
    file: relativePath(localFile), output: relativePath(output)
  }), silentLogger), /No matching GitHub Release asset named missing\.zip/);
  assert.equal(requests.length, 1);
  await assert.rejects(fs.access(output), { code: 'ENOENT' });
});

test('rejects an invalid existing manifest before requesting GitHub data', async (t) => {
  const tempDir = await makeTempDir(t);
  const output = path.join(tempDir, 'latest.json');
  await fs.writeFile(output, '{not json');
  const requests = mockGitHub(t, []);

  await assert.rejects(generateManifest(generateArgs({
    component: 'launcher', tag: 'v1', file: 'missing.zip', output: relativePath(output)
  }), silentLogger), /Existing manifest is not valid JSON/);
  assert.equal(requests.length, 0);
  assert.equal(await fs.readFile(output, 'utf8'), '{not json');

  await fs.writeFile(output, JSON.stringify({ schemaVersion: 1, components: [] }));
  await assert.rejects(generateManifest(generateArgs({
    component: 'launcher', tag: 'v1', file: 'missing.zip', output: relativePath(output)
  }), silentLogger), /unsupported structure; refusing to overwrite/);
  assert.equal(requests.length, 0);
});

test('initializes a blank manifest without fake release values', async (t) => {
  const tempDir = await makeTempDir(t);
  const bytes = Buffer.from('real local test asset');
  const assetFiles = [{ name: 'launcher.zip', bytes }];
  const release = makeRelease('launcher-v1', assetFiles);
  mockGitHub(t, [{ release, assetFiles }]);
  const localFile = path.join(tempDir, 'launcher.zip');
  const output = path.join(tempDir, 'latest.json');
  await fs.writeFile(localFile, bytes);
  await fs.writeFile(output, '  \n');

  await generateManifest(generateArgs({
    component: 'launcher', tag: release.tag_name,
    file: relativePath(localFile), output: relativePath(output)
  }), silentLogger);

  const manifest = JSON.parse(await fs.readFile(output, 'utf8'));
  assert.equal(manifest.components.launcher.version, release.tag_name);
  assert.equal(manifest.components.launcher.assets[0].sha256, sha256(bytes));
  assert.equal(manifest.components.gamePack, null);
});

test('rejects an asset path that traverses outside the repository without network access', async (t) => {
  const tempDir = await makeTempDir(t);
  const output = path.join(tempDir, 'latest.json');
  const requests = mockGitHub(t, []);

  await assert.rejects(generateManifest(generateArgs({
    component: 'launcher', tag: 'v1', file: '../outside.zip', output: relativePath(output)
  }), silentLogger), /Unsafe asset path/);
  assert.equal(requests.length, 0);
});

test('rejects maps.pwn as a game-pack installer file without network access', async (t) => {
  const tempDir = await makeTempDir(t);
  const output = path.join(tempDir, 'latest.json');
  const requests = mockGitHub(t, []);

  await assert.rejects(generateManifest(generateArgs({
    component: 'game-pack', tag: 'v1', file: 'maps.pwn', output: relativePath(output)
  }), silentLogger), /maps\.pwn is not a player game installation package/);
  assert.equal(requests.length, 0);
});