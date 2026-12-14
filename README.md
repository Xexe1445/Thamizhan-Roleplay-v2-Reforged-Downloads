# thamizhan-roleplay-v2-reforged-downloads

This repository stores the schema-v2 release manifest for the TRP launcher, full client, and future mod updates.

- `manifests/latest.json` is the local production manifest.
- Client ZIPs are complete initial installations.
- Mod ZIPs contain future incremental updates under `modloader/TRP/` or `cleo/TRP/`.
- The launcher can contain multiple installer assets.

Register an existing published client without committing the 1.1 GB ZIP:

```powershell
node scripts/generate-manifest.js --repo Xexe1445/Thamizhan-Roleplay-v2-Reforged-Downloads --component client --tag trp-game-pack-v1.0.0
```

The generator resolves the release through GitHub, requires exactly one `.zip` asset, and uses GitHub's asset size and `sha256:` digest. Verify configured assets with:

```powershell
node scripts/verify-assets.js
```
