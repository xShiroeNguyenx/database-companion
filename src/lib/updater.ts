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

/**
 * A plugin error as a sentence that names the cause. Exported for tests.
 * Only a missing key or placeholder endpoint counts as "not configured"; a
 * signature that fails to verify is a rejected update, never a setup hint.
 */
export function friendlyUpdateError(e: unknown): Error {
  const msg = String((e as { message?: string })?.message ?? e);
  if (/example\.invalid/i.test(msg)) {
    return new UpdaterNotConfigured(
      "Update server unreachable: the release endpoint is still a placeholder. " +
        "See docs/UPDATES.md to point it at your releases.",
    );
  }
  // A key problem (empty, undecodable) mentions the key; a bad signature talks about verifying.
  if (/pub ?key|public key/i.test(msg) && !/verif/i.test(msg)) {
    return new UpdaterNotConfigured(
      "Updates are not configured yet: this build has no signing public key. " +
        "See docs/UPDATES.md to generate a keypair and set the endpoint.",
    );
  }
  if (/signature|minisign/i.test(msg)) {
    return new Error(`The update was rejected: its signature did not verify against this build's key (${msg}).`);
  }
  if (/\b404\b|not found|valid release json/i.test(msg)) {
    return new Error(`No published release was found at the update endpoint yet (${msg}).`);
  }
  if (/dns|failed to lookup|connect|network|timed? ?out|request/i.test(msg)) {
    return new Error(`Could not reach the update server; check the internet connection (${msg}).`);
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
    throw friendlyUpdateError(e);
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
    throw friendlyUpdateError(e);
  }
  await relaunch();
}
