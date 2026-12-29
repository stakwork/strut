/**
 * The `vector` + `fts` extensions the graph backend requires
 * (plans/ladybug-backend.md ruling 4), PINNED: the bytes strut checked
 * against the core it ships, by sha256.
 *
 * Why not Ladybug's own `INSTALL`: extension.ladybugdb.com serves them at
 * `v<extension version>/<platform>/<name>/`, a path Ladybug's CI rewrites
 * with every build of its main branch. On 2026-10-20 the `v0.21.0` files
 * became builds that need symbols the 0.21.2 addon does not export
 * (`ValueVector::setAllNull`, `Transaction::isUnCommitted`), and
 * Cloudflare's edges served the old file or the new one depending on the
 * machine — so the same install opened its graph on one machine and failed
 * on the next (a desktop package that could not boot, CI skipping every
 * Ladybug suite on some runs).
 *
 * So where there is a pin for the loaded core on this platform, strut
 * downloads those bytes, verifies them (src/audio/download.ts) and loads
 * them by path from `<STRUT_MODEL_DIR>/ladybug/`, named by their hash. The
 * copy lives on the stakwork/strut release named in `baseUrl`
 * (`STRUT_LADYBUG_EXTENSION_URL` names a mirror). They are Ladybug's builds,
 * never rebuilt here: taken from Ladybug's extension repository image at the
 * immutable digest in `source` (built 2026-11-25 from the release), and each checked
 * against the 0.23.1 addon of its platform — every `lbug::` symbol the
 * extension imports is one the addon exports (`nm`) — then loaded and
 * queried (an FTS and a vector index) on darwin-arm64, linux-arm64 and
 * linux-x64.
 *
 * Why 0.23.1: 0.21's full-text search skips live nodes once a word is on
 * about 1,000 of them and one has been edited (LadybugDB/ladybug#1319);
 * 0.22's index build can hang for good on words that are not ASCII (#1669).
 *
 * Another core (a host that resolved a newer @ladybugdb/core) or a platform
 * without a pin falls back to `INSTALL`, with a warning. Bumping the core
 * means new pins: the extension version from `SHOW_LOADED_EXTENSIONS()`,
 * the files for each platform from an extension-repo image built for that
 * core, the symbol check against each platform's addon, a release with the
 * files, and this table.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInstaller, type Installer } from "../../audio/download.js";
import { bootEnv } from "../../env.js";
import { modelDirFromEnv } from "../../model-dir.js";

export const EXTENSION_NAMES = ["vector", "fts"] as const;
export type ExtensionName = (typeof EXTENSION_NAMES)[number];

export interface ExtensionPin {
  sha256: string;
  bytes: number;
}

export interface ExtensionPins {
  /** The @ladybugdb/core these were checked against (`Database.getVersion()`). */
  core: string;
  /** Ladybug's extension version for that core: the path segment
   *  extension.ladybugdb.com files them under. */
  version: string;
  /** Where the bytes came from. */
  source: string;
  /** The release holding them, `<platform>-lib<name>.lbug_extension` each. */
  baseUrl: string;
  /** Ladybug's platform names (`osx_arm64`, `linux_amd64`, …). */
  platforms: Readonly<Record<string, Readonly<Record<ExtensionName, ExtensionPin>>>>;
}

export const LADYBUG_EXTENSION_PINS: ExtensionPins = {
  core: "0.23.1",
  version: "0.23.0",
  source: "ghcr.io/ladybugdb/extension-repo@sha256:1e27612a272ab6db80f882db22fd72d37a92912a0fc91b8c3f27b4c61b55a49d (2026-11-25)",
  baseUrl: "https://github.com/stakwork/strut/releases/download/ladybug-extensions-0.23.0",
  platforms: {
    osx_arm64: {
      vector: { sha256: "a069cdccc1846a6942a1827d4798332c5063999ae3236c008f98233a4db913d5", bytes: 803_656 },
      fts: { sha256: "167d2989ac9365756650a4fefd637955850332fec9b7fde538b4f03a2451896f", bytes: 1_629_000 },
    },
    osx_amd64: {
      vector: { sha256: "911c9bb10c6986902cd3d01ee0d71d8faa1339f3936f692492681c5b82578448", bytes: 820_928 },
      fts: { sha256: "c94dadaa744d00804e4db6daa51207363a7597540aec82a0a92a74f652fdb6b4", bytes: 1_640_680 },
    },
    linux_amd64: {
      vector: { sha256: "98bd6fba57c042295f41560c9a6b551db463e4287d881b7cc6f06f2311b5803b", bytes: 1_164_344 },
      fts: { sha256: "a877c7c48f8402f0f1120c9d03b1590de5f06eb42ef1fd2a154dd00f3d964b2d", bytes: 2_305_528 },
    },
    linux_arm64: {
      vector: { sha256: "5620551a09f5941a62fdfece02a42dca5c4c190962e25a6e5592dcfb384432a9", bytes: 1_142_576 },
      fts: { sha256: "57ba0de90e522c9ad14781f60ff036b69d9389925015009cb25cd5e4139eb0cd", bytes: 2_280_104 },
    },
  },
};

/** Ladybug's name for a Node platform, or undefined where it builds none. */
export function extensionPlatform(platform: string = process.platform, arch: string = process.arch): string | undefined {
  const os = platform === "darwin" ? "osx" : platform === "linux" ? "linux" : undefined;
  const cpu = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : undefined;
  return os && cpu ? `${os}_${cpu}` : undefined;
}

/** The release asset's name for one extension. */
export function extensionAsset(platform: string, name: ExtensionName): string {
  return `${platform}-lib${name}.lbug_extension`;
}

export interface PinnedOptions {
  pins?: ExtensionPins;
  /** Ladybug's platform name; default this machine's. */
  platform?: string;
  /** Default `STRUT_MODEL_DIR` (src/model-dir.ts). */
  modelDir?: string;
  /** Default `STRUT_LADYBUG_EXTENSION_URL`, else `pins.baseUrl`. */
  baseUrl?: string;
  install?: Installer;
}

export type PinnedExtensions = { files: Record<ExtensionName, string> } | { none: string };

// One installer for the process: two opens at once share each download.
const installer = createInstaller({ log: (msg) => console.log(`[graph] ${msg}`) });

/** The pinned files for `core` on this platform, downloaded and verified on
 *  first use: `{ files }`, each a path to LOAD. `{ none }` says why there
 *  is no pin; a download that fails (the network, the hash) throws. */
export async function pinnedExtensions(core: string, o: PinnedOptions = {}): Promise<PinnedExtensions> {
  const pins = o.pins ?? LADYBUG_EXTENSION_PINS;
  if (core !== pins.core) return { none: `strut's pinned extensions are for ladybug ${pins.core}, and ${core} is loaded` };
  const platform = o.platform ?? extensionPlatform();
  const forPlatform = platform ? pins.platforms[platform] : undefined;
  if (!platform || !forPlatform) return { none: `strut has no pinned ladybug extensions for ${platform ?? `${process.platform}-${process.arch}`}` };
  const root = join(o.modelDir ?? modelDirFromEnv(), "ladybug");
  const base = (o.baseUrl ?? bootEnv()["STRUT_LADYBUG_EXTENSION_URL"] ?? pins.baseUrl).replace(/\/+$/, "");
  const install = o.install ?? installer;
  const files = {} as Record<ExtensionName, string>;
  for (const name of EXTENSION_NAMES) {
    const pin = forPlatform[name];
    const file = `lib${name}.lbug_extension`;
    // Named by the hash: a new pin is a new folder, never a stale file reused.
    const dir = join(root, `${name}-${pin.sha256.slice(0, 16)}`);
    await install({ id: `ladybug ${name} ${pins.version} ${platform}`, url: `${base}/${extensionAsset(platform, name)}`, sha256: pin.sha256, bytes: pin.bytes, file }, dir);
    files[name] = join(dir, file);
  }
  return { files };
}

/** The extensions in `from` (the desktop package's native/, signed with its
 *  app), copied to `<STRUT_MODEL_DIR>/ladybug/bundled/<core>/` for strut to
 *  load from there: a path that stays put across builds sharing a data
 *  folder. A graph a process could not close leaves a WAL naming the
 *  extension paths it loaded, and replaying it fails once that path is gone
 *  (a deleted dev build, a moved app). One folder per core, so a build on
 *  another core never rewrites the files one on this core loads; within it
 *  a file whose bytes differ (another build's signature) is replaced by a
 *  rename, so a strut still holding the old one keeps it. */
export async function stableExtensionDir(from: string, core: string, modelDir: string = modelDirFromEnv()): Promise<string> {
  const dir = join(modelDir, "ladybug", "bundled", core);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  for (const name of EXTENSION_NAMES) {
    const file = `lib${name}.lbug_extension`;
    const want = await readFile(join(from, file));
    const have = await readFile(join(dir, file)).catch(() => null);
    if (have?.equals(want)) continue;
    const temp = join(dir, `.${file}.${process.pid}`);
    try {
      await writeFile(temp, want, { mode: 0o755 });
      await rename(temp, join(dir, file));
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
  }
  return dir;
}
