#!/usr/bin/env node
/**
 * Desktop launcher — strut with the defaults a native host (or someone who
 * just downloaded the tarball) wants, with no env to set
 * (plans/local-desktop-and-stt.md §2.5). Staged beside `build/` by
 * `package:desktop`; a host spawns `node desktop.js` and reads one stdout line:
 *
 *   {"event":"ready","port":51234,"host":"127.0.0.1","key":"…"}
 *
 * Defaults (each one an env override): the workspace on one LadybugDB file
 * when the package carries Ladybug and its two extensions in native/
 * (plans/ladybug-backend.md §7.1: `desktop.json`, written by
 * package-desktop.mjs, says what was staged — a filesystem workspace the
 * package finds under the data dir is imported into the file at the first
 * boot), else the filesystem workspace; the graph's embedder on only when
 * the embeddings stack came along; the app build's esbuild binary from
 * native/ (ESBUILD_BINARY_PATH); bind 127.0.0.1 on an OS-picked port;
 * workspace under the platform app-support dir, models under the platform
 * cache dir, a random API key per launch, and git keeping this machine's
 * own credentials for a run with no token for a repository's host
 * (`STRUT_GIT_LOCAL=1`: this is one person's own machine). `--open` launches the web UI in
 * the default browser, which has dictation built in — the quickest way to
 * try the recognizer.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

// strut needs Node 22, and workspace custom steps are .ts files loaded by
// Node's own type stripping (on by default from 22.18; earlier 22.x only
// with --experimental-strip-types).
if (Number(process.versions.node.split(".")[0]) < 22 || !process.features.typescript) {
  console.error(
    `strut: Node ${process.version} can't run strut: 22.18 or newer required (type stripping ${process.features.typescript === false ? "off" : "unavailable"})`,
  );
  process.exit(1);
}

if (args[0] !== "move" && (args.includes("--help") || args.includes("-h"))) {
  console.log(`usage: strut [--open]
       strut move <check|send|serve|fetch> …   (strut move --help)

Runs strut locally with desktop defaults. Prints a JSON ready line on stdout
({"event":"ready","port","host","key"}) and the UI URL on stderr.

  --open   open the web UI in the default browser

Env overrides (all optional): STRUT_WORKSPACE, STRUT_CACHE_DIR, STRUT_API_KEY,
STRUT_HOST, STRUT_PORT, STRUT_WORKSPACE_BACKEND (ladybug when the package
carries it, else fs), STRUT_GRAPH_DB, STRUT_LADYBUG_EXTENSION_DIR,
STRUT_GRAPH_EMBEDDINGS, STRUT_SECRET_KEY, STRUT_STT_MODEL,
STRUT_STT_PARTIAL_MODEL, STRUT_GIT_LOCAL (1, this machine's own git
credentials for a run with no token for the host; 0 turns it off),
STRUT_LOCAL_AGENTS (1, the coding agents installed here are offered; 0 hides them),
STRUT_SOLO (1, one person's strut: Jamie offers no Share and no Everyone; 0 shows them),
STRUT_SCALE (1, scale runs start here: the scale workflow and its wall; 0 turns them off),
STRUT_JAMIE_CONNECT (0, Jamie offers no Connect: Peel cannot reach a strut on
loopback to link; unset it to show Connect),
ESBUILD_BINARY_PATH (native/esbuild when the package carries it),
ANTHROPIC_API_KEY.

STRUT_EXIT_ON_STDIN_EOF=1 exits when stdin closes: a host that spawns strut
with a stdin pipe it never writes to gets it shut down when the host dies,
crash or force quit included (the kernel closes the pipe).`);
  process.exit(0);
}

const env = process.env;
const home = homedir();
const os = platform();
const dflt = (k, v) => {
  if (env[k] === undefined || env[k] === "") env[k] = v;
};
const appSupport =
  os === "darwin"
    ? join(home, "Library", "Application Support")
    : os === "win32"
      ? env["APPDATA"] || join(home, "AppData", "Roaming")
      : env["XDG_DATA_HOME"] || join(home, ".local", "share");
const cacheRoot =
  os === "darwin"
    ? join(home, "Library", "Caches")
    : os === "win32"
      ? env["LOCALAPPDATA"] || join(home, "AppData", "Local")
      : env["XDG_CACHE_HOME"] || join(home, ".cache");

// What package-desktop.mjs staged (absent when run from a checkout: fs).
let staged = {};
try {
  staged = JSON.parse(readFileSync(join(here, "desktop.json"), "utf-8"));
} catch {
  /* no manifest: a checkout, not a package */
}
const nativeDir = join(here, "native");
const ladybug =
  staged.ladybug === true &&
  typeof staged.ladybugVersion === "string" &&
  ["lbugjs.node", "libvector.lbug_extension", "libfts.lbug_extension"].every((f) => existsSync(join(nativeDir, f)));
dflt("STRUT_WORKSPACE_BACKEND", ladybug ? "ladybug" : "fs");
if (ladybug) {
  // Without the embeddings stack (package:desktop --no-embeddings) the graph
  // is fulltext-only; the default would try to load MiniLM for nothing.
  if (!staged.embeddings) dflt("STRUT_GRAPH_EMBEDDINGS", "off");
}
// The app build's esbuild: package-desktop.mjs moves its binary into native/
// (relocateEsbuild), out of the @esbuild/<platform> package esbuild looks in.
const esbuildBin = join(nativeDir, os === "win32" ? "esbuild.exe" : "esbuild");
if (existsSync(esbuildBin)) dflt("ESBUILD_BINARY_PATH", esbuildBin);
dflt("STRUT_HOST", "127.0.0.1");
// One person's own machine: a run with no token for a repository's host
// keeps this machine's git credentials (src/git-hosts.ts). A server leaves it off.
dflt("STRUT_GIT_LOCAL", "1");
// The coding agents installed here (Claude Code, Codex, …) are offered to
// this machine's person, each on their own login (acp/agents).
dflt("STRUT_LOCAL_AGENTS", "1");
// One person's strut: Jamie offers no sharing and no Everyone.
dflt("STRUT_SOLO", "1");
// Scale runs start from a person's own machine: its Chrome plays the
// phones, never the box under test (plans/scale-tests.md).
dflt("STRUT_SCALE", "1");
// No Connect (linking Peel) in Jamie: Peel cannot reach a strut on loopback.
dflt("STRUT_JAMIE_CONNECT", "0");
dflt("STRUT_PORT", "0");
dflt("STRUT_WORKSPACE", join(appSupport, "strut", "workspace"));
dflt("STRUT_CACHE_DIR", cacheRoot); // models land at <cacheRoot>/strut/models
dflt("STRUT_WEB_DIST", join(here, "web", "dist"));
dflt("STRUT_API_KEY", randomBytes(24).toString("hex"));
// The commit package-desktop.mjs staged: what `strut move check` compares.
if (staged.strut) dflt("STRUT_VERSION", staged.strut);
env["STRUT_READY_KEY"] = "1"; // put the key on the ready line for the host

if (ladybug && !env["STRUT_LADYBUG_EXTENSION_DIR"]) {
  // The graph backend REQUIRES both extensions (ruling 4); the package's
  // copies, never a download — a notarised app cannot fetch them. Loaded
  // from a copy under the model dir, not native/: a WAL names the paths it
  // loaded, so a graph left open by one build must replay in the next, from
  // wherever that build lives.
  try {
    const { stableExtensionDir } = await import("./build/graph/ladybug/extensions.js");
    env["STRUT_LADYBUG_EXTENSION_DIR"] = await stableExtensionDir(nativeDir, staged.ladybugVersion);
  } catch (err) {
    console.error("strut: copying the ladybug extensions failed, loading them from native/:", err);
    env["STRUT_LADYBUG_EXTENSION_DIR"] = nativeDir;
  }
}

// `strut move …` (docs/moving.md, "Moving strut to another host"): over the
// stopped strut's folders, with the defaults above (STRUT_WORKSPACE), and
// no server.
if (args[0] === "move") {
  const { main } = await import("./build/move/cli.js");
  process.exit(await main(args.slice(1)));
}

// Every way out is a clean stop (the next boot resumes the runs it cut off
// as a planned restart, not a crash: src/server.ts `markCleanStop`), and
// closes the graph file first: a process that exits with it open leaves a
// WAL Ladybug cannot recover its full-text index from.
let leaving = false;
/** Set once the server module is loaded; before that there is no strut. */
let markCleanStop = () => {};
const leave = async (why) => {
  if (leaving) return;
  leaving = true;
  console.error(`strut: ${why}, exiting`);
  markCleanStop();
  // A close that hangs must not keep a host waiting (it SIGKILLs after seconds).
  setTimeout(() => process.exit(0), 1500).unref();
  try {
    const { closeAllLadybug } = await import("./build/graph/ladybug/db.js");
    await closeAllLadybug();
  } catch (err) {
    console.error("strut: closing the graph failed:", err);
  }
  process.exit(0);
};
// A second signal while closing is the person insisting. A signal after
// stdin closed is not: a host stops strut with both at once (Peel closes
// stdin, then SIGTERM, then SIGKILL two seconds on), and that signal waits
// for the close like the first.
let signalled = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    if (signalled) process.exit(0);
    signalled = true;
    void leave(sig);
  });
}

if (env["STRUT_EXIT_ON_STDIN_EOF"] === "1") {
  // A host that holds our stdin pipe open sets this so we exit with it: the
  // kernel closes the pipe when the host dies, even on a crash or force quit.
  const bye = () => void leave("stdin closed (STRUT_EXIT_ON_STDIN_EOF=1)");
  process.stdin.on("end", bye);
  process.stdin.on("error", bye);
  process.stdin.resume();
}

await mkdir(env["STRUT_WORKSPACE"], { recursive: true });

// startServer empties process.env (src/env.ts: the key must not be readable
// by a step), so read what the URL needs first.
const { STRUT_HOST: uiHost, STRUT_API_KEY: uiKey } = env;
const server = await import("./build/server.js");
markCleanStop = server.markCleanStop;
const port = await server.startServer();
const url = `http://${uiHost}:${port}/?key=${uiKey}`;
console.error(`strut ui: ${url}`);
if (args.includes("--open")) {
  const [cmd, cmdArgs] =
    os === "darwin" ? ["open", [url]] : os === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  spawn(cmd, cmdArgs, { stdio: "ignore", detached: true }).on("error", () => {}).unref();
}
