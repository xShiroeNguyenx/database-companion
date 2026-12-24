import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";

/**
 * In-app updates via `tauri-plugin-updater`.
 *
 * Release builds are signed with a minisign key and published together with a
 * `latest.json` manifest; the app checks that manifest and verifies the
 * signature before it installs anything. Until a real key and endpoint are
 * configured in `tauri.conf.json`, `checkForUpdate` reports that instead of
 * failing with a raw plugin error — see docs/UPDATES.md.
 */

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  notes?: string;
  date?: string;
  /** Handle used by `installUpdate`. */
  handle: Update;
}

export class UpdaterNotConfigured extends Error {}

function friendly(e: unknown): Error {
  const msg = String((e as { message?: string })?.message ?? e);
  if (/pub ?key|public key|minisign|signature/i.test(msg)) {
    return new UpdaterNotConfigured(
      "Updates are not configured yet: this build has no signing public key. " +
        "See docs/UPDATES.md to generate a keypair and set the endpoint.",
    );
  }
  if (/example\.invalid|dns|failed to lookup|connect|network|request/i.test(msg)) {
    return new UpdaterNotConfigured(
      "Update server unreachable — the release endpoint is still a placeholder. " +
        "See docs/UPDATES.md to point it at your releases.",
    );
  }
  return new Error(msg);
}

/** Returns the available update, or null when already up to date. */
export async function checkForUpdate(): Promise<UpdateInfo | null> {
  try {
    const update = await check();
    if (!update) return null;
    return {
      version: update.version,
      currentVersion: update.currentVersion,
      notes: update.body,
      date: update.date,
      handle: update,
    };
  } catch (e) {
    throw friendly(e);
  }
}

/**
 * Download + install, reporting bytes as they arrive, then relaunch.
 * `onProgress` receives (downloaded, total|null).
 */
export async function installUpdate(
  info: UpdateInfo,
  onProgress: (downloaded: number, total: number | null) => void,
): Promise<void> {
  let downloaded = 0;
  let total: number | null = null;
  try {
    await info.handle.downloadAndInstall((event) => {
      switch (event.event) {
        case "Started":
          total = event.data.contentLength ?? null;
          onProgress(0, total);
          break;
        case "Progress":
          downloaded += event.data.chunkLength;
          onProgress(downloaded, total);
          break;
        case "Finished":
          onProgress(total ?? downloaded, total);
          break;
      }
    });
  } catch (e) {
    throw friendly(e);
  }
  await relaunch();
}
