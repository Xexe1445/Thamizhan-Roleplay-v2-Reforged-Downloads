# Release publishing

This repository's production manifest is `manifests/latest.json`. It uses schema-v2 with `launcher`, `client`, and `mods`. `manifests/latest.json.example` documents the manifest shape and contains no release data.

## Prepare a release

1. Build the launcher installer, a distribution-approved complete TRP client ZIP, or mod-update ZIPs and review each archive.
2. Do not include original Rockstar GTA San Andreas or unauthorized SA-MP files in a redistributable package unless distribution rights are confirmed. The publisher is responsible for ownership and distribution review; scripts cannot establish copyright ownership.
3. Do not use `maps.pwn` as a player game installation package. The generator rejects protected GTA/SAMP filenames and unsuitable paths.
4. Create and publish a real, stable GitHub Release in the configured repository. Attach the exact artifacts that players should download. Do not use draft or prerelease releases for this production manifest.

## Generate or update a component

Run these commands from the repository root, replacing the angle-bracketed values with the tag and local files from a release you actually published. They are placeholders, not URLs or version values.

```powershell
node scripts/generate-manifest.js --repo Xexe1445/Thamizhan-Roleplay-v2-Reforged-Downloads --component launcher --tag <published-launcher-tag> --file <path-to-launcher-asset>
node scripts/generate-manifest.js --repo Xexe1445/Thamizhan-Roleplay-v2-Reforged-Downloads --component client --tag <published-client-tag>
node scripts/generate-manifest.js --repo Xexe1445/Thamizhan-Roleplay-v2-Reforged-Downloads --component mods --tag <published-mods-tag> --file <path-to-mod-update.zip>
```

Run only the command for the component being released. A `client` or `mods` release must attach exactly one complete `.zip` archive as its only asset. Launcher releases may contain one or more installer assets and do not need to be ZIP files.

The ZIP must be a non-empty, single-disk ZIP32 archive using stored or deflate entries. ZIP64 and other compression methods are not supported. Its entries must be under `modloader/TRP/` or `cleo/TRP/`; absolute paths, drive letters, backslashes, traversal, encrypted entries, symlinks, and duplicate file paths are rejected. Known protected GTA San Andreas files (`anim.img`, `carcols.dat`, `clothes.img`, `cutscene.img`, `default.dat`, `default.ide`, `gta.dat`, `gta3.img`, `gta_int.img`, `gta_sa.exe`, `gta_sa.set`, `handling.cfg`, `main.scm`, `player.img`, `script.img`, `vehicles.img`, `weapon.dat`, and `weapons.dat`) and `maps.pwn` are rejected by filename. The generator checks ZIP structure and entry names; it does not determine ownership or detect copyrighted files renamed to evade these checks. Review the complete archive and do not include unauthorized GTA San Andreas base-game files.

Client releases must also attach exactly one `.json` inventory sidecar. The manifest stores that sidecar under `components.client.inventory`; it preserves the sidecar name, official GitHub download URL, byte size, SHA-256 digest, and exact 479-file count. The generator verifies that the sidecar describes the exact published client ZIP.

Each invocation resolves the release tag through the GitHub Releases API, matches the local asset by exact name, obtains its actual `browser_download_url`, and streams the hosted file to confirm that the exact byte size and SHA-256 match the local file. The manifest's version, release notes, and release page URL come from GitHub's release metadata. Updating one component preserves the launcher, client, and mods entries already present in the manifest.

The generator writes `manifests/latest.json` only after the release asset has been matched and verified. It refuses draft or prerelease releases, missing files/assets, multiple client or mod assets, malformed or unsuitable ZIPs, and mismatched bytes. It never makes up release values. A `GITHUB_TOKEN` environment variable may be set to authenticate API and asset requests and raise GitHub's rate limit; do not put a token in this repository.

Launcher releases may continue to contain multiple installer assets. Use one GitHub Release per component; launcher, client, and mod versions and notes are independent.

## Verify before committing

```powershell
node scripts/verify-assets.js
node scripts/verify-assets.js --component launcher
node scripts/verify-assets.js --component client
node scripts/verify-assets.js --component mods
```

The verifier downloads each selected asset from its manifest URL as a stream and checks both byte size and SHA-256. Review the manifest diff and verify that the release page and artifact are the intended ones before committing changes. Do not publish a release or change the production manifest until the real release and its distribution rights are confirmed.