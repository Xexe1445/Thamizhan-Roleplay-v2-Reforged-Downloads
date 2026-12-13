# Release publishing

This repository's production manifest is `manifests/latest.json`. Keep it empty until at least one real, published GitHub Release is ready. `manifests/latest.json.example` documents the manifest shape and intentionally contains no release data.

## Prepare a release

1. Build the launcher or player game-pack artifact and review its contents.
2. Do not include GTA San Andreas base-game files (including executable, data, audio, or other original game assets) unless distribution rights have been confirmed. The publisher is responsible for checking the contents of archives; the scripts cannot establish copyright ownership.
3. Do not use `maps.pwn` as a player game installation package. It is not a game-pack artifact, and the generator rejects it as a game-pack input.
4. Create and publish a real, stable GitHub Release in the configured repository. Attach the exact artifacts that players should download. Do not use draft or prerelease releases for this production manifest.

## Generate or update a component

Run these commands from the repository root, replacing the angle-bracketed values with the tag and local artifact file(s) from the release you actually published. They are placeholders, not URLs or version values. Asset paths must be relative to the repository and must not traverse outside it or resolve through a symlink outside it.

```powershell
node scripts/generate-manifest.js --repo Xexe1445/Thamizhan-Roleplay-v2-Reforged-Downloads --component launcher --tag <published-launcher-tag> --file <path-to-launcher-asset>
node scripts/generate-manifest.js --repo Xexe1445/Thamizhan-Roleplay-v2-Reforged-Downloads --component game-pack --tag <published-game-pack-tag> --file <path-to-game-pack-asset>
```

Run only the command for the component being released. Each invocation resolves the tag through the GitHub Releases API, matches each local file by exact asset name, obtains the asset's actual `browser_download_url`, and streams the hosted asset to confirm that its size and SHA-256 match the local file. The manifest's version, release notes, and release page URL come from GitHub's release metadata. The other component's existing entry is preserved.

The generator writes `manifests/latest.json` only after all supplied files have been matched and verified. It refuses draft or prerelease releases, missing assets, mismatched bytes, and `maps.pwn` as a game-pack input. It never makes up release values. A `GITHUB_TOKEN` environment variable may be set to authenticate API and asset requests and raise GitHub's rate limit; do not put a token in this repository.

Multiple assets for one component can be supplied by repeating `--file`. Each file's basename must exactly match an asset attached to that GitHub Release. Use one release per component; launcher and game-pack versions and notes are independent.

## Verify before committing

```powershell
node scripts/verify-assets.js
node scripts/verify-assets.js --component launcher
node scripts/verify-assets.js --component game-pack
```

The verifier downloads each selected asset from its manifest URL as a stream and checks both byte size and SHA-256. Review the manifest diff and verify that the release page and artifact are the intended ones before committing changes. Do not publish a release or change the production manifest until the real release and its distribution rights are confirmed.