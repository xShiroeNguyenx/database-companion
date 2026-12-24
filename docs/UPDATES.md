# Enabling in-app updates

The app ships with `tauri-plugin-updater` wired up (Settings → **Updates** →
*Check for updates*), but with a **placeholder endpoint and no signing key** —
so a fresh clone reports "Updates are not configured yet" instead of silently
doing nothing. Three steps switch it on.

## 1. Generate a signing keypair

```bash
npm run tauri signer generate -- -w ~/.tauri/database-companion.key
```

This prints a **public key** and writes the **private key** to the given path.
The private key never belongs in the repository.

## 2. Put the public key in the config

`src-tauri/tauri.conf.json`:

```jsonc
"plugins": {
  "updater": {
    "endpoints": ["https://github.com/<owner>/<repo>/releases/latest/download/latest.json"],
    "pubkey": "<the public key printed in step 1>",
    "windows": { "installMode": "passive" }
  }
}
```

`endpoints` may contain the `{{target}}`, `{{arch}}` and `{{current_version}}`
placeholders if you host per-platform manifests. A single `latest.json`
published by the release workflow works for all platforms and needs none of
them.

## 3. Add the private key to CI

In the GitHub repository, **Settings → Secrets and variables → Actions**:

| Secret                               | Value                                             |
| ------------------------------------ | ------------------------------------------------- |
| `TAURI_SIGNING_PRIVATE_KEY`          | contents of `~/.tauri/database-companion.key`      |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | the password you chose (empty string if you didn't) |

`.github/workflows/release.yml` already reads both, builds for Windows, macOS
(Intel + Apple Silicon) and Linux, and attaches `latest.json` to the release
(`includeUpdaterJson: true`).

## Cutting a release

1. Bump the version in **three** places — they must match:
   `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`.
2. Update `CHANGELOG.md` (and the `.vi` / `.ja` translations).
3. Tag and push:

   ```bash
   git tag v1.1.0
   git push origin v1.1.0
   ```

4. The workflow opens a **draft** release. Check the artifacts, then publish it —
   the updater only sees published releases.

## How the check behaves

- The app requests the manifest, compares its `version` with
  `CARGO_PKG_VERSION`, and offers the update only if it is newer.
- The downloaded bundle's minisign signature is verified against `pubkey`
  before anything is installed — a mismatched or unsigned artifact is rejected.
- On Windows the installer runs in `passive` mode (progress bar, no prompts);
  the app then relaunches itself through `tauri-plugin-process`.

## Turning updates off

Remove the `updater` block from `tauri.conf.json` and set
`"createUpdaterArtifacts": false` in `bundle`. The Updates section stays
visible but reports that updates are not configured.
