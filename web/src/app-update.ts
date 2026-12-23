// Detects when a hosted app's live version or in-place build has moved ahead
// of the bundle currently running in an open tab (e.g. a new `strut/jamie`
// version deployed, or `strut/jamie` rebuilt in place after `strut/views`
// updated). Pure; tested by web/src/app-update.test.ts.

export interface AppBuildStampInput {
  builtAt?: string;
  hash?: string;
  imports?: Array<{ name: string; version: string; hash: string }>;
}

export interface AppUpdate {
  /** The live version to load on refresh (same as loaded on an in-place rebuild). */
  version: string;
  /** True when the same version was rebuilt in place (e.g. an imported kit changed). */
  rebuilt: boolean;
  /** The latest build stamp, when known (used to distinguish successive rebuilds). */
  stamp?: string | null;
}

/** How often an open app tab checks for a newer version or in-place rebuild. */
export const APP_UPDATE_POLL_MS = 60_000;

/** Minimum gap between checks triggered by tab focus / visibility changes. */
export const APP_UPDATE_MIN_GAP_MS = 15_000;

/** A comparable fingerprint of a version's `dist/build.json`. Changes whenever
 *  the app is rebuilt in place (new `builtAt`, source `hash`, or imported kit
 *  version/hash). */
export function buildStamp(info: AppBuildStampInput | null | undefined): string | null {
  if (!info) return null;
  const imports = Array.isArray(info.imports)
    ? info.imports
        .map((i) => `${i.name}@${i.version}:${i.hash}`)
        .sort()
        .join(",")
    : "";
  const parts = [info.builtAt ?? "", info.hash ?? "", imports].filter(Boolean);
  return parts.length ? parts.join("|") : null;
}

/** Compare what the open tab loaded against what the server currently serves. */
export function detectAppUpdate(opts: {
  loadedVersion: string;
  loadedStamp: string | null;
  liveVersion?: string | null;
  latestStamp?: string | null;
  pinnedVersion?: boolean;
}): AppUpdate | null {
  if (!opts.pinnedVersion && opts.liveVersion && opts.liveVersion !== opts.loadedVersion) {
    return { version: opts.liveVersion, rebuilt: false, stamp: opts.latestStamp ?? null };
  }
  if (opts.loadedStamp && opts.latestStamp && opts.latestStamp !== opts.loadedStamp) {
    return { version: opts.loadedVersion, rebuilt: true, stamp: opts.latestStamp };
  }
  return null;
}

/** Stable identity of a detected update, so dismissing one hides that update
 *  until a newer version or rebuild arrives. */
export function updateKey(u: AppUpdate): string {
  return `${u.version}|${u.rebuilt ? "rebuilt" : "version"}|${u.stamp ?? ""}`;
}
