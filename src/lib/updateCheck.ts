/** Rules of the automatic update check; the check itself is in lib/updater.ts. */

export const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
/** How often the running app looks whether a check is due; also the wait after a failed one. */
export const TICK_MS = 60 * 60 * 1000;

/** What is kept between runs. `found` is the newer version the last check saw. */
export interface UpdateMemo {
  checkedAt: number | null;
  found: string | null;
}

export const NO_MEMO: UpdateMemo = { checkedAt: null, found: null };

/** Stored text → memo; anything unreadable counts as "never checked". */
export function parseMemo(raw: string | null): UpdateMemo {
  try {
    const v = JSON.parse(raw ?? "null") as Partial<UpdateMemo> | null;
    return {
      checkedAt: typeof v?.checkedAt === "number" && Number.isFinite(v.checkedAt) ? v.checkedAt : null,
      found: typeof v?.found === "string" ? v.found : null,
    };
  } catch {
    return NO_MEMO;
  }
}

/** A day has passed. A time in the future (the clock was set back) counts as due too. */
export function isCheckDue(checkedAt: number | null, now: number): boolean {
  return checkedAt === null || checkedAt > now || now - checkedAt >= CHECK_EVERY_MS;
}

/** `1.10.0` is newer than `1.9.3`. Versions that are not `x.y.z` are never newer. */
export function isNewerVersion(candidate: string, installed: string): boolean {
  const parts = (v: string) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())?.slice(1).map(Number);
  const a = parts(candidate);
  const b = parts(installed);
  if (!a || !b) return false;
  const i = a.findIndex((n, k) => n !== b[k]);
  return i >= 0 && a[i] > b[i];
}
