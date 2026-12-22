import { before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import { fileArtifactsCapability } from "../capabilities.js";
import { createStrut } from "../createStrut.js";
import { fileToken } from "../auth.js";
import { MemoryRunStore } from "../store.js";
import { FileWorkspaceStore } from "../workspace.js";
import { treeFiles } from "../version.js";
import { kitForTests } from "../test-util/app-kit.js";
import { appManifests, appOrigin, createApps, strutRepository, type AppsCapability, type AppVersionManifest } from "./apps.js";
import type { KitLocation } from "./kit.js";
import { readBuildInfo } from "./build.js";
import appList from "../steps/lib/app/list.js";
import appGet from "../steps/lib/app/get.js";
import appInit from "../steps/lib/app/init.js";
import appCheckout from "../steps/lib/app/checkout.js";
import appBuild from "../steps/lib/app/build.js";
import appPublish from "../steps/lib/app/publish.js";
import appPin from "../steps/lib/app/pin.js";
import appGrant from "../steps/lib/app/grant.js";
import appLook from "../steps/lib/app/look.js";

/**
 * The apps capability (plans/apps.md §1.2, §1.3, §8, §9), the `app/*` steps
 * over it, and the `/apps` routes (§7.2): a publish builds first and a
 * failing build publishes nothing; `stale` and `missing`; checkout and init;
 * the meta surface's grant rules against a person's door; the file route
 * serving the document with the token in its meta under `?t=` and without
 * the meta or scripts under the key; a token for another app refused.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = join(HERE, "__fixtures__", "hello");
const SEALED_WF = "name: grader-run\nsealed: true\nsteps:\n  - id: a\n    type: log\n    config: { message: hi }\n";

let kit: KitLocation;
let root: string;
before(async () => {
  kit = await kitForTests();
  // Its real path: an app step answers the real path of the app's folder,
  // and macOS's tmpdir is behind a link (/var → /private/var).
  root = await realpath(await mkdtemp(join(tmpdir(), "strut-apps-")));
});

let n = 0;
const fresh = (name = "d") => join(root, `${name}-${++n}`);

async function writeApp(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, dirname(rel)), { recursive: true });
    await writeFile(join(dir, rel), text, "utf8");
  }
  return dir;
}
const app = (manifest: string, body = 'export default function App() { return <p className="p-2">hi</p>; }\n') => ({ "app.yaml": manifest, "src/App.tsx": body });

/** A registry with a sealed grader and the sealed meta namespace, as `isSealedStep` reads them. */
const REGISTRY = { "grader/judge": { type: "grader/judge", sealed: true }, "graph/graph-get": { type: "graph/graph-get" }, "meta/run-workflow": { type: "meta/run-workflow" }, llm: { type: "llm" } } as unknown as Record<string, never>;

function setup(): { ws: FileWorkspaceStore; apps: AppsCapability; dataDir: string } {
  const dataDir = fresh("ws");
  const ws = new FileWorkspaceStore(dataDir);
  return { ws, apps: createApps({ workspace: ws, kit, getRegistry: () => REGISTRY, now: () => new Date(0) }), dataDir };
}

describe("the apps capability", () => {
  it("a publish builds first; a failing build publishes nothing; a good one records the version and copies the directory, dist/ included", async () => {
    const { ws, apps, dataDir } = setup();
    const dir = await writeApp(fresh(), app("title: Broken\n", 'export default function App() { return <p>{eval("1")}</p>; }\n'));
    const broken = await apps.publish(dir, "hello", { surface: "person" });
    assert.equal(broken.ok, false);
    assert.match(broken.ok ? "" : broken.errors[0]!, /calls eval/);
    assert.deepEqual(await ws.listApps(), []);
    assert.ok(!existsSync(join(dataDir, "apps")), "nothing on disk either");

    const good = fresh();
    await cp(FIXTURE, good, { recursive: true });
    const r = await apps.publish(good, "hello", { surface: "person", actor: "alice" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    assert.deepEqual([r.name, r.version, r.changed, r.warnings], ["hello", "v1", true, []]);
    const at = (await apps.versionDir("hello"))!;
    assert.equal(at.path, join(dataDir, "apps", "hello", "v1"));
    for (const f of ["app.yaml", "src/App.tsx", "public/logo.svg", "dist/index.html", "dist/build.json"]) assert.ok(existsSync(join(at.path, f)), f);
    const view = (await apps.get("hello"))!;
    assert.deepEqual([view.version, view.hash, view.missing, view.stale, view.owner, view.inertGrants], ["v1", r.hash, false, false, "alice", []]);
    assert.equal(view.publisher, undefined, "a person's publish stamps no publisher");
    assert.ok(view.files.includes("dist/index.html") && view.files.includes("src/components/ui/badge.tsx"));
    assert.equal(view.build?.hash, r.hash);
    assert.equal(view.dir, at.path);

    // An edit is the next version; the same tree again re-activates it and REBUILDS its document.
    await writeFile(join(good, "src", "lib", "greet.ts"), 'export function greet(w: string) { return `Yo, ${w}`; }\n');
    const v2 = await apps.publish(good, "hello", { surface: "person" });
    assert.ok(v2.ok && v2.version === "v2" && v2.changed);
    assert.ok((await readFile(join(dataDir, "apps", "hello", "v2", "dist", "index.html"), "utf8")).includes("Yo, "));
    const again = await apps.publish(good, "hello", { surface: "person" });
    assert.ok(again.ok && again.version === "v2" && !again.changed);
    assert.deepEqual((await ws.listApps()).map((a) => [a.name, a.activeVersion, a.versions]), [["hello", "v2", ["v1", "v2"]]]);
  });

  it("preview: built under the publish's checks and hosted in place under a label, no version recorded; a failing build or a refused grant previews nothing; an hour, then gone", async () => {
    let clock = 0;
    const dataDir = fresh("ws");
    const ws = new FileWorkspaceStore(dataDir);
    const apps = createApps({ workspace: ws, kit, getRegistry: () => REGISTRY, now: () => new Date(clock) });
    const dir = fresh();
    await cp(FIXTURE, dir, { recursive: true });
    const p = await apps.preview(dir, "hello", { surface: "ai" });
    assert.ok(p.ok, p.ok ? "" : p.errors.join("\n"));
    assert.match(p.version, /^preview-[0-9a-f]{12}$/);
    assert.equal(await ws.getApp("hello"), null, "nothing recorded");
    assert.ok(!existsSync(join(dataDir, "apps")), "nothing copied");
    assert.ok(existsSync(join(dir, "dist", "index.html")), "built in place");
    assert.deepEqual(await apps.versionDir("hello", p.version), { path: dir, version: p.version, hash: p.hash });
    assert.equal(await apps.versionDir("other", p.version), null);
    // Previews do not move the published app: a publish after is v1, then another preview is not v2.
    assert.ok((await apps.publish(dir, "hello", { surface: "ai" })).ok);
    await writeFile(join(dir, "src", "lib", "greet.ts"), 'export function greet(w: string) { return `Yo, ${w}`; }\n');
    const p2 = await apps.preview(dir, "hello", { surface: "ai" });
    assert.ok(p2.ok && p2.version !== p.version);
    assert.deepEqual(Object.keys((await ws.getApp("hello"))!.versions), ["v1"]);

    const broken = await writeApp(fresh(), app("title: Broken\n", 'export default function App() { return <p>{eval("1")}</p>; }\n'));
    const bad = await apps.preview(broken, "broken", { surface: "ai" });
    assert.equal(bad.ok, false);
    assert.match(bad.ok ? "" : bad.errors[0]!, /calls eval/);
    const paid = await writeApp(fresh(), app("title: Paid\ngrants:\n  steps: [llm]\n"));
    const refused = await apps.preview(paid, "paid", { surface: "ai" });
    assert.match(refused.ok ? "" : refused.errors.join("\n"), /paid or shell-shaped/);

    clock += 61 * 60_000;
    assert.equal(apps.previewOf("hello", p2.version), null, "an hour on, gone");
    assert.equal(await apps.versionDir("hello", p2.version), null);
  });

  it("get: stale after the version's sources change or an imported kit moves (unless pinned); missing when the directory is gone", async () => {
    const { apps, dataDir } = setup();
    const kitDir = await writeApp(fresh(), { "app.yaml": "title: UI\n", "src/index.ts": 'export const PILL = "one";\n', "src/App.tsx": "export default () => null;\n" });
    assert.ok((await apps.publish(kitDir, "acme/ui", { surface: "person" })).ok);
    const importer = await writeApp(fresh(), app("title: Importer\n", 'import { PILL } from "acme/ui";\nexport default function App() { return <p>{PILL}</p>; }\n'));
    const pinned = await writeApp(fresh(), app("title: Pinned\n", 'import { PILL } from "acme/ui@v1";\nexport default function App() { return <p>{PILL}</p>; }\n'));
    assert.ok((await apps.publish(importer, "importer", { surface: "person" })).ok);
    assert.ok((await apps.publish(pinned, "pinned", { surface: "person" })).ok);
    assert.equal((await apps.get("importer"))!.stale, false);
    assert.deepEqual((await apps.get("importer"))!.build!.imports, [{ name: "acme/ui", version: "v1", hash: (await apps.get("acme/ui"))!.hash }]);
    assert.deepEqual((await apps.get("pinned"))!.build!.imports[0]!.pinned, true);

    await writeFile(join(kitDir, "src", "index.ts"), 'export const PILL = "two";\n');
    assert.ok((await apps.publish(kitDir, "acme/ui", { surface: "person" })).ok);
    assert.equal((await apps.get("importer"))!.stale, true, "the kit it imports moved");
    assert.equal((await apps.get("pinned"))!.stale, false, "a pinned import did not");

    // A source edited in the version's directory: the document is older than the sources.
    const at = (await apps.versionDir("importer"))!;
    await writeFile(join(at.path, "src", "App.tsx"), 'import { PILL } from "acme/ui";\nexport default function App() { return <b>{PILL}</b>; }\n');
    assert.equal((await apps.get("importer"))!.stale, true);
    assert.equal((await apps.build(at.path, { name: "importer" })).ok, true, "app/build on the version rebuilds it in place");
    assert.equal((await apps.get("importer"))!.stale, false);
    assert.equal((await readBuildInfo(at.path))!.imports[0]!.version, "v2", "built against the kit's active version now");

    // The directory alone gone: restored from the version's history and rebuilt.
    await rm(join(dataDir, "apps", "pinned", "v1"), { recursive: true, force: true });
    const back = (await apps.get("pinned"))!;
    assert.deepEqual([back.missing, back.stale, back.build?.hash], [false, false, back.hash]);
    // The history gone with it (a graph copied without its dataDir): missing.
    await rm(join(dataDir, "apps", "pinned", "v1"), { recursive: true, force: true });
    await rm(join(dataDir, "apps", "pinned", ".trees"), { recursive: true, force: true });
    const gone = (await apps.get("pinned"))!;
    assert.deepEqual([gone.missing, gone.stale, gone.files, gone.build], [true, true, [], null]);
  });

  it("rebuildStale: a live page behind an app it imports is built again as the same version, held or not; a pinned import and an older release are left alone; one that no longer builds keeps its document", async () => {
    const { apps, dataDir } = setup();
    const ui = (text: string, name = "PILL") => ({ "app.yaml": "title: UI\n", "src/index.ts": `export const ${name} = "${text}";\n`, "src/App.tsx": "export default () => null;\n" });
    const publish = async (name: string, files: Record<string, string>) => {
      const r = await apps.publish(await writeApp(fresh(), files), name, { surface: "person" });
      assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
      return r.version;
    };
    const page = (from: string, tag = "p") => app("title: Page\n", `import { PILL } from "${from}";\nexport default function App() { return <${tag}>{PILL}</${tag}>; }\n`);
    const doc = (name: string, v = "v1") => readFile(join(dataDir, "apps", name, v, "dist", "index.html"), "utf8");

    await publish("acme/ui", ui("pill-one"));
    await publish("pinned", page("acme/ui@v1"));
    await publish("apart", app("title: Apart\n"));
    await publish("held", page("acme/ui"));
    await apps.promote("held", "v1");
    await publish("held", page("acme/ui", "b"));
    await apps.promote("held", "v2");
    assert.deepEqual(await apps.rebuildStale(), { rebuilt: [], failed: [] }, "nothing moved");

    await publish("acme/ui", ui("pill-two"));
    assert.deepEqual(await apps.rebuildStale({ importing: "acme/other" }), { rebuilt: [], failed: [] }, "only the pages importing that app");
    assert.deepEqual(await apps.rebuildStale({ stopped: () => true }), { rebuilt: [], failed: [] });
    const before = (await apps.get("held"))!;
    assert.deepEqual(await apps.rebuildStale({ importing: "acme/ui" }), { rebuilt: ["held@v2"], failed: [] });
    const held = (await apps.get("held"))!;
    assert.deepEqual([held.version, held.hash, held.live, held.stale], ["v2", before.hash, "r2", false]);
    assert.match(await doc("held", "v2"), /pill-two/);
    assert.match(await doc("held", "v1"), /pill-one/, "a rollback serves what was live");
    assert.match(await doc("pinned"), /pill-one/);

    // The import drops what the page uses: the page it has stays.
    await publish("acme/ui", ui("pill-three", "CHIP"));
    const r = await apps.rebuildStale();
    assert.deepEqual([r.rebuilt, r.failed.length], [[], 1]);
    assert.match(r.failed[0]!, /^held@v2: .*PILL/);
    assert.match(await doc("held", "v2"), /pill-two/);
    assert.deepEqual((await readdir(join(dataDir, "apps", "held"))).filter((e) => e.startsWith(".rebuild")), [], "no build left behind");

    await apps.delete("acme/ui");
    assert.deepEqual(await apps.rebuildStale(), { rebuilt: [], failed: [] }, "the import is gone: nothing to build the page with");
  });

  it("history: each source file stored once; the active version and the newest 5 keep their folder; an older one is restored and rebuilt on read; rollback to one restores it", async () => {
    const { ws, apps, dataDir } = setup();
    const dir = await writeApp(fresh(), { ...app("title: H\n"), "src/big.ts": `export const BIG = ${JSON.stringify("x".repeat(20_000))};\n` });
    const folder = join(dataDir, "apps", "h");
    for (let i = 1; i <= 8; i++) {
      await writeFile(join(dir, "src", "App.tsx"), `export default function App() { return <p>version ${i}</p>; }\n`);
      const r = await apps.publish(dir, "h", { surface: "person" });
      assert.ok(r.ok && r.version === `v${i}`, r.ok ? r.version : r.errors.join("\n"));
    }
    const kept = (v: number) => existsSync(join(folder, `v${v}`));
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(kept), [false, false, false, true, true, true, true, true], "v1–v3 dropped, v4–v8 kept");
    for (let i = 1; i <= 8; i++) assert.ok(existsSync(join(folder, ".trees", `v${i}.json`)), `v${i}'s tree`);
    // app.yaml and big.ts once, App.tsx once per version.
    const objects = await treeFiles(join(folder, ".objects"), () => false);
    assert.equal(objects.length, 2 + 8);

    // An old version read again: its sources back as published, its document rebuilt.
    const v1 = (await apps.get("h", "v1"))!;
    assert.deepEqual([v1.missing, v1.stale, v1.build?.hash], [false, false, v1.hash]);
    assert.ok((await readFile(join(folder, "v1", "src", "App.tsx"), "utf8")).includes("version 1"));
    assert.ok((await readFile(join(folder, "v1", "dist", "index.html"), "utf8")).includes("version 1"));
    assert.deepEqual((await readdir(folder)).filter((e) => e.startsWith(".restore")), [], "no restore left behind");

    // Rollback to an evicted version: restored, live, and the folders kept move with it.
    await apps.promote("h", "v2");
    assert.equal((await ws.getApp("h"))!.version, "v2");
    assert.ok(existsSync(join(folder, "v2", "dist", "index.html")));
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(kept), [false, true, false, true, true, true, true, true], "v2 is live; v1 dropped again");
    // Following latest again, v2 keeps its folder: a release names it.
    await apps.setLive("h", null);
    assert.equal((await ws.getApp("h"))!.version, "v8");
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map(kept), [false, true, false, true, true, true, true, true], "a release's version is never evicted");
    assert.equal((await apps.versionDir("h", "v3"))!.path, join(folder, "v3"));
    assert.ok(existsSync(join(folder, "v3", "dist", "index.html")), "versionDir restores too");
  });

  it("releases (plans/app-releases.md): promote holds the app with a lock on what it reaches; a publish is a draft; roll back, follow latest, drift", async () => {
    const { ws, apps } = setup();
    await ws.publishStep("t/echo", "export default {};\n");
    await ws.publishStep("t/tool", "export default {};\n");
    await ws.publishStep("x/unused", "export default {};\n");
    const CHILD = (m: string) => `name: child\nsteps:\n  - id: e\n    type: t/echo\n    config: { message: ${m} }\n`;
    await ws.publishWorkflow("child", "v1", CHILD("one"));
    await ws.publishWorkflow("wf", "v1", "name: wf\nsteps:\n  - id: s\n    type: subflow\n    config: { workflow: child }\n  - id: a\n    type: agent\n    config: { prompt: hi, agentTools: ['t/*'] }\n");
    const dir = await writeApp(fresh(), app("title: Rel\ngrants:\n  workflows: [wf]\n"));
    assert.ok((await apps.publish(dir, "rel", { surface: "person" })).ok);

    // Promote: a release, the app held at it, the lock naming every version the page reaches.
    const r1 = await apps.promote("rel", "v1", { by: "alice" });
    assert.deepEqual([r1.id, r1.version, r1.by], ["r1", "v1", "alice"]);
    assert.deepEqual(r1.lock.workflows, { wf: { version: "v1", hash: r1.lock.workflows["wf"]?.hash }, child: { version: "v1", hash: r1.lock.workflows["child"]?.hash } });
    assert.ok(r1.lock.workflows["wf"]?.hash && r1.lock.workflows["child"]?.hash);
    assert.deepEqual(Object.keys(r1.lock.steps).sort(), ["t/echo", "t/tool"], "a subflow's step and an agent's glob grant — never a step nothing reaches");
    assert.equal(r1.lock.floating, undefined);

    // Held: a publish is a draft, and says so.
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>two</p>; }\n");
    const draft = await apps.publish(dir, "rel", { surface: "ai" });
    assert.ok(draft.ok);
    assert.deepEqual([draft.version, draft.live, draft.liveVersion, draft.release], ["v2", false, "v1", "r1"]);
    assert.match(draft.note!, /v2 is a draft.*version: "v2"/);
    assert.equal((await ws.getApp("rel"))!.version, "v1", "people still open v1");
    const view = (await apps.get("rel"))!;
    assert.deepEqual([view.live, view.releases?.map((r) => r.id), "lock" in view.releases![0]!], ["r1", ["r1"], false], "get carries the releases without their locks");

    // The workflows move on: the live release says how far behind it is.
    await ws.publishWorkflow("child", "v2", CHILD("two"));
    let rel = (await apps.releases("rel"))!;
    assert.deepEqual([rel.live, rel.behind], ["r1", [{ kind: "workflow", name: "child", locked: "v1", current: "v2" }]]);

    // Promote the draft: a new lock. Roll back to r1, adding nothing. Follow latest.
    const r2 = await apps.promote("rel", "v2");
    assert.deepEqual([r2.id, r2.lock.workflows["child"]?.version], ["r2", "v2"]);
    await apps.setLive("rel", "r1");
    rel = (await apps.releases("rel"))!;
    assert.deepEqual([(await ws.getApp("rel"))!.version, rel.live, rel.releases.length], ["v1", "r1", 2]);
    await apps.setLive("rel", null);
    assert.deepEqual([(await ws.getApp("rel"))!.version, (await apps.releases("rel"))!.live], ["v2", "latest"]);
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>three</p>; }\n");
    const live = await apps.publish(dir, "rel", { surface: "ai" });
    assert.ok(live.ok && live.live && live.version === "v3" && !live.note, "following latest, a publish is live");

    // A release whose lock names something gone cannot be made live again.
    await ws.deleteWorkflow("child");
    await assert.rejects(apps.setLive("rel", "r1"), /r1 cannot be made live again: workflow child@v1 no longer exists/);
    await assert.rejects(apps.setLive("rel", "r9"), /not found/);
    await assert.rejects(apps.promote("rel", "v9"), /not found/);
    await assert.rejects(apps.promote("nope", "v1"), /not found/);
  });

  it("releases: what a lock cannot see is named, and every custom step is locked when the closure cannot be read; a seeded app cannot be held", async () => {
    const { ws, apps } = setup();
    await ws.publishStep("x/unused", "export default {};\n");
    await ws.publishWorkflow("dyn", "v1", "name: dyn\nsteps:\n  - id: pick\n    type: subflow\n    config: { workflow: \"{{ input.which }}\" }\n  - id: go\n    type: run/launch\n    config: { workflow: other }\n");
    const dir = await writeApp(fresh(), app("title: Dyn\ngrants:\n  workflows: [dyn]\n"));
    assert.ok((await apps.publish(dir, "dyn-app", { surface: "person" })).ok);
    const r = await apps.promote("dyn-app", "v1");
    assert.deepEqual(Object.keys(r.lock.workflows), ["dyn"]);
    assert.deepEqual(Object.keys(r.lock.steps), ["x/unused"]);
    assert.deepEqual(r.lock.floating, [
      '"run/launch" starts other runs, which run current versions',
      "part of the closure could not be read, so every custom step is locked and some workflows may not be",
      'subflow step "pick" chooses its workflow at run time',
    ]);

    const seeded = await writeApp(fresh(), app("title: Seeded\n"));
    assert.ok((await apps.publish(seeded, "strut/seeded", { surface: "person", source: "seed" })).ok);
    await assert.rejects(apps.promote("strut/seeded", "v1"), /seeded by strut.*cannot be held/);
    assert.deepEqual(await apps.pin("strut/seeded", true), {}, "a seeded app is pinned without a hold");
    assert.deepEqual([(await ws.getApp("strut/seeded"))?.pinned, (await ws.getApp("strut/seeded"))?.live], [true, undefined]);
  });

  it("compact: a version published before the history gets its tree and its folder dropped when not kept; one whose files changed is left alone", async () => {
    const { ws, apps, dataDir } = setup();
    const dir = await writeApp(fresh(), app("title: L\n"));
    const folder = join(dataDir, "apps", "legacy");
    // Published as strut did before ./objects.ts: the directory, dist/ included, and nothing else.
    for (let i = 1; i <= 7; i++) {
      await writeFile(join(dir, "src", "App.tsx"), `export default function App() { return <p>legacy ${i}</p>; }\n`);
      const built = await apps.build(dir, { name: "legacy" });
      assert.ok(built.ok);
      const r = await ws.publishApp("legacy", built.hash, built.manifest);
      await cp(dir, (await ws.materializeAppVersion("legacy", r.version)).path, { recursive: true });
    }
    await writeFile(join(folder, "v1", "src", "App.tsx"), "export default () => null;\n");
    assert.ok(!existsSync(join(folder, ".trees")));

    const c = await apps.compact();
    assert.deepEqual(c, { recorded: 6, evicted: 1, mismatched: ["legacy@v1"] });
    assert.ok(existsSync(join(folder, "v1")), "an edited folder is never dropped");
    assert.ok(!existsSync(join(folder, "v2")), "v2 is recorded and not kept");
    assert.ok((await readFile(join((await apps.versionDir("legacy", "v2"))!.path, "dist", "index.html"), "utf8")).includes("legacy 2"), "and comes back");
    assert.deepEqual(await apps.compact(), { recorded: 0, evicted: 1, mismatched: ["legacy@v1"] }, "a second pass drops only what was read back");
  });

  it("origin says where an app comes from, which is where a change to it goes: made here, a package's, a repository opened here, strut's own", async () => {
    // The words a list's line carries (app/recent, app/list, app/get).
    assert.equal(appOrigin({ seeded: false }), undefined, "made here: no mark");
    assert.equal(appOrigin({ seeded: false, package: "acme/hello" }), "package acme/hello");
    // A repository is written as the lists of Recent Work write one: host/owner/name.
    assert.equal(appOrigin({ seeded: false, package: "acme/hello" }, { url: "https://github.com/acme/hello.git" }), "repo github.com/acme/hello, opened here");
    assert.equal(appOrigin({ seeded: true, package: "strut/kit" }, { url: "https://github.com/acme/hello" }), "strut's own", "a seed is put back at boot, whatever else is true of it");
    // A seeded app's line names strut's repository: a server that holds it
    // changes the code there, and any other changes a copy.
    assert.equal(appOrigin({ seeded: true }, undefined, "github.com/acme/strut"), "strut's own, from github.com/acme/strut");
    assert.equal(strutRepository(), "github.com/stakwork/strut", "what strut's package.json says (`repository`)");

    const ws = new FileWorkspaceStore(fresh("ws"));
    const opened = new Set<string>();
    const apps = createApps({ workspace: ws, kit, getRegistry: () => REGISTRY, now: () => new Date(0), repoOf: async (pkg) => (opened.has(pkg) ? { url: `https://github.com/${pkg}` } : undefined) });
    const src = fresh();
    await cp(FIXTURE, src, { recursive: true });
    const upstream = { package: "acme/hello", version: "1.0.0", digest: "d1", source: { ref: "git+https://github.com/acme/hello@main" }, secrets: [] };
    assert.ok((await apps.publish(src, "board", { surface: "person" })).ok);
    assert.ok((await apps.publish(src, "acme/hello/game", { surface: "person", upstream })).ok);
    assert.ok((await apps.publish(src, "elsewhere", { surface: "person", upstream })).ok);
    assert.ok((await apps.publish(src, "strut/thing", { surface: "person", source: "seed" })).ok);

    assert.equal(await apps.origin!("board"), undefined);
    assert.equal(await apps.origin!("acme/hello/game"), "package acme/hello", "installed: an edit here is this server's copy");
    assert.equal(await apps.origin!("elsewhere"), undefined, "an item is its package's only under its prefix: a copy under another name is made here");
    assert.equal(await apps.origin!("strut/thing"), "strut's own, from github.com/stakwork/strut");
    assert.equal(await createApps({ workspace: ws, kit, getRegistry: () => REGISTRY, repository: "git.example/fork/strut" }).origin!("strut/thing"), "strut's own, from git.example/fork/strut", "a host may say where its strut's code lives");
    assert.equal(await apps.origin!("nope"), undefined);
    // Opened as a repository (Packages → Repos): edited here, in place.
    opened.add("acme/hello");
    assert.equal(await apps.origin!("acme/hello/game"), "repo github.com/acme/hello, opened here");
  });

  it("checkout copies a version into an empty directory; init scaffolds the template, or copies an installed app with no upstream", async () => {
    const { ws, apps } = setup();
    const src = fresh();
    await cp(FIXTURE, src, { recursive: true });
    assert.ok((await apps.publish(src, "hello", { surface: "person", upstream: { package: "acme/hello", version: "1.0.0", digest: "d1", source: { ref: "file:/tmp/acme-hello" }, secrets: [] } })).ok);
    const to = fresh("co");
    const co = await apps.checkout("hello", to);
    assert.deepEqual([co.path, co.version], [to, "v1"]);
    assert.ok(existsSync(join(to, "src", "App.tsx")) && existsSync(join(to, "dist", "index.html")));
    await assert.rejects(apps.checkout("hello", to), /not empty/);
    await assert.rejects(apps.checkout("hello", fresh("co"), "v9"), /no version v9/);
    await assert.rejects(apps.checkout("nope", fresh("co")), /not found/);

    const scaffold = await apps.init(fresh("init"));
    assert.equal(scaffold.template, "default");
    assert.deepEqual(scaffold.files, ["app.yaml", "journeys/home.yaml", "src/App.tsx", "src/styles.css"]);
    assert.ok(existsSync(join(scaffold.path, "db")), "an empty db/");
    assert.ok((await apps.build(scaffold.path)).ok, "the scaffold builds");
    const copied = await apps.init(fresh("init"), "hello");
    assert.ok(copied.files.includes("src/App.tsx") && !copied.files.some((f) => f.startsWith("dist/")), "a copy of the sources, no dist");
    assert.ok((await apps.publish(copied.path, "hello-copy", { surface: "person" })).ok);
    assert.equal((await ws.getApp("hello-copy"))?.upstream, undefined, "a copy under a new name has no upstream");
    await assert.rejects(apps.init(fresh("init"), "nope"), /no template "nope" — strut's templates: default, game; or the name of an installed app/);
    assert.deepEqual(await apps.templates(), ["default", "game"]);
  });

  it("the meta surface may not grant llm / agent / exec, a sealed step or a sealed workflow; a person may", async () => {
    const { ws, apps } = setup();
    await ws.publishWorkflowByContent("grader-run", SEALED_WF);
    await ws.publishWorkflow("plain", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] });
    const cases: Array<[string, RegExp]> = [
      ["grants:\n  steps: [llm]\n", /grants\.steps: "llm" is a paid or shell-shaped step \(llm, agent, exec\) — the workflow is the unit of spend/],
      ["grants:\n  steps: [graph/*, exec]\n", /"exec" is a paid or shell-shaped step/],
      ["grants:\n  steps: ['*']\n", /"\*" reaches "llm", a paid or shell-shaped step/],
      ["grants:\n  steps: [meta/*]\n", /"meta\/\*" is sealed — a person may grant it \(POST \/apps\); the meta surface may not/],
      ["grants:\n  steps: [grader/judge]\n", /"grader\/judge" is sealed/],
      ["grants:\n  steps: [grader/*]\n", /"grader\/\*" reaches "grader\/judge", sealed/],
      ["grants:\n  workflows: [plain, grader-run]\n", /grants\.workflows: "grader-run" is a sealed workflow/],
      ["grants:\n  automations: ['acme/ops/*']\n", /grants\.automations: "acme\/ops\/\*" — only a person lets an app manage a workflow's schedules .*Ask for it with app\/grant \{ name: "g", automations: \["acme\/ops\/\*"\] \}: a person approves it on a card/],
      ["grants:\n  automations: [grader-run]\n", /grants\.automations: "grader-run" — only a person lets an app manage/],
    ];
    for (const [grants, re] of cases) {
      const dir = await writeApp(fresh(), app(`title: G\n${grants}`));
      const ai = await apps.publish(dir, "g", { surface: "ai", actor: "bot" });
      assert.equal(ai.ok, false, grants);
      assert.match(ai.ok ? "" : ai.errors.join("\n"), re);
      assert.equal(await ws.getApp("g"), null, "nothing published");
      const person = await apps.publish(dir, "g", { surface: "person", actor: "alice" });
      assert.ok(person.ok, person.ok ? "" : `${grants}: ${person.errors.join("\n")}`);
      assert.equal(await ws.deleteApp("g"), true);
    }
    // What the meta surface may grant: deterministic steps and plain workflows — stamped `ai`.
    const dir = await writeApp(fresh(), app("title: OK\ngrants:\n  workflows: [plain]\n  steps: [graph/*]\n"));
    const ok = await apps.publish(dir, "ok", { surface: "ai", actor: "bot", source: "agent" });
    assert.ok(ok.ok);
    const rec = (await ws.getApp("ok"))!;
    assert.deepEqual([rec.publisher, rec.owner, rec.versions["v1"]?.source], ["ai", "bot", "agent"]);
  });

  it("a granted custom step that reaches a service a visitor's call never carries (the shell) is a warning on the build, the preview and the publish", async () => {
    // book-scanner, 2026-11-19: a worker app's page loads its ledger through
    // its own step, which reads a file with the shell. Tom, a member, sees it;
    // every worker who signs in through Peel is a visitor, and it fails.
    const { ws, apps } = setup();
    const ledger = `import { z } from "zod";
export default {
  type: "book/ledger",
  input: z.object({}),
  output: z.object({ rows: z.array(z.unknown()) }),
  async run(_cfg, ctx) {
    const out = await ctx.services.shell("cat /data/workspace/book-scanning/ledger.jsonl");
    return { rows: out.stdout.split("\\n").filter(Boolean).map((l) => JSON.parse(l)) };
  },
};
`;
    await ws.publishStep("book/ledger", ledger);
    await ws.publishStep("book/price", 'export default { type: "book/price", async run(cfg, ctx) { return (await ctx.services.http(cfg.url)).json(); } };\n');
    const dir = await writeApp(fresh(), app("title: Book scanner\ngrants:\n  steps: [book/ledger, book/price, graph/graph-get]\n"));
    const flagged = (warnings: string[]) => warnings.filter((w) => w.includes("visitor"));
    const built = await apps.build(dir, { name: "book-scanner" });
    assert.ok(built.ok, built.ok ? "" : built.errors.join("\n"));
    assert.deepEqual(flagged(built.warnings).length, 1, built.warnings.join("\n"));
    assert.match(flagged(built.warnings)[0]!, /grants\.steps: "book\/ledger" uses ctx\.services\.shell, which a visitor's call never carries — .*Peel/);
    const preview = await apps.preview(dir, "book-scanner", { surface: "ai" });
    assert.ok(preview.ok);
    assert.equal(flagged(preview.warnings).length, 1);
    const published = await apps.publish(dir, "book-scanner", { surface: "ai", actor: "jamie" });
    assert.ok(published.ok, "a warning: a member's page still runs it");
    assert.deepEqual(flagged(published.warnings).map((w) => w.split(" uses ")[0]), ['grants.steps: "book/ledger"']);
  });

  it("a package's worker step is warned only for what even a worker's call lacks; any other step as before", async () => {
    // stakwork/stakwork, 2026-12-11: its worker's page calls steps that wake
    // a run (parking), pay (pay) and withdraw (payouts), and was warned for
    // each — though a signed-in visitor's call runs them with the package's reach.
    const dataDir = fresh("ws");
    const ws = new FileWorkspaceStore(dataDir);
    const worker = (type: string) => ({ type, worker: true });
    const registry = { ...REGISTRY, "acme/people/next": worker("acme/people/next"), "acme/people/sweep": worker("acme/people/sweep"), "acme/people/unlisted": worker("acme/people/unlisted") } as unknown as Record<string, never>;
    const apps = createApps({ workspace: ws, kit, getRegistry: () => registry, now: () => new Date(0) });
    const upstream = { package: "acme/people", version: "0.1.0", digest: "d", source: { ref: "file:/acme" }, secrets: [], pay: true as const, provides: { worker: ["acme/people/next", "acme/people/sweep"] } };
    const step = (type: string, body: string) => `export default { type: "${type}", async run(cfg, ctx) { ${body} } };\n`;
    const publish = (type: string, body: string) => ws.publishStep(type, step(type, body), undefined, undefined, { source: "install", upstream });
    await publish("acme/people/next", "ctx.services.parking.wake(cfg.workflow, cfg.runId); await ctx.services.pay.balance(ctx.actor); return ctx.services.payouts.view();");
    await publish("acme/people/sweep", "return ctx.services.trials.start(cfg);");
    // `worker: true` but not in provides.worker: a visitor's call gives it a visitor's few.
    await publish("acme/people/unlisted", "return ctx.services.parking.wake(cfg.workflow, cfg.runId);");
    // In provides.worker but no `worker: true`: no worker's step either.
    await ws.publishStep("acme/people/plain", step("acme/people/plain", "return ctx.services.artifacts.list(cfg.runId);"), undefined, undefined, { source: "install", upstream: { ...upstream, provides: { worker: ["acme/people/plain"] } } });
    const dir = await writeApp(fresh(), app("title: Desk\ngrants:\n  steps: [acme/people/*]\n"));
    const built = await apps.build(dir, { name: "acme/people/desk" });
    assert.ok(built.ok, built.ok ? "" : built.errors.join("\n"));
    assert.deepEqual(built.warnings.filter((w) => w.startsWith("grants.steps:")).sort(), [
      'grants.steps: "acme/people/sweep" uses ctx.services.trials, which a worker\'s call never carries — it fails for every worker',
      'grants.steps: "acme/people/unlisted" uses ctx.services.parking, which a visitor\'s call never carries — ' +
        "a member's page runs it, but on a public page it fails for every visitor, each worker who signs in through Peel included. " +
        "Keep what the page lists in rows of a type the app declares (data.graph) or in useAppState, and do shell, file or " +
        'app-database work in a workflow the app grants and launches (the App Concept, "Signed-in visitors")',
    ]);
    // `acme/people/plain` is not in the registry the glob reads: named, it is warned as any step.
    const plain = await apps.build(await writeApp(fresh(), app("title: Plain\ngrants:\n  steps: [acme/people/plain]\n")), { name: "acme/people/plain-page" });
    assert.ok(plain.ok);
    assert.deepEqual(plain.warnings.map((w) => w.split(", which ")[0]), ['grants.steps: "acme/people/plain" uses ctx.services.artifacts']);
  });
});

describe("what the app door remembers (appManifests)", () => {
  const entry = (title: string, version = "v1"): AppVersionManifest => ({ version, manifest: { title } as AppVersionManifest["manifest"], seeded: false });

  it("a version is loaded once; a miss is never remembered; a write forgets every version of that app alone", async () => {
    const memo = appManifests();
    let loads = 0;
    const read = (name: string, version: string | undefined, got: AppVersionManifest | null) => memo.read(name, version, async () => (loads++, got));
    assert.equal(await read("a", "v1", null), null);
    assert.equal((await read("a", "v1", entry("one")))?.manifest.title, "one", "the miss was not kept");
    assert.equal((await read("a", "v1", entry("other")))?.manifest.title, "one");
    assert.equal((await read("a", undefined, entry("live", "v2")))?.version, "v2", "the live version, apart from any label");
    assert.equal((await read("a", undefined, entry("later", "v3")))?.version, "v2");
    assert.equal((await read("b", "v1", entry("b")))?.manifest.title, "b");
    assert.equal(loads, 4);
    memo.forget("a");
    assert.equal((await read("a", "v1", entry("two")))?.manifest.title, "two");
    assert.equal((await read("a", undefined, entry("live", "v3")))?.version, "v3");
    assert.equal((await read("b", "v1", entry("other")))?.manifest.title, "b", "another app's stay");
  });

  it("a load that began before a write is handed back and not kept", async () => {
    const memo = appManifests();
    let release!: () => void;
    const slow = memo.read("a", "v1", async () => {
      await new Promise<void>((r) => (release = r));
      return entry("before the write");
    });
    memo.forget("a");
    release();
    assert.equal((await slow)?.manifest.title, "before the write");
    assert.equal((await memo.read("a", "v1", async () => entry("after")))?.manifest.title, "after");
  });
});

describe("a person's grant of a sealed workflow (src/apps/grants.ts)", () => {
  it("lifts the meta surface's refusal for that app and workflow only, by name, before the first publish; delete drops it", async () => {
    const { ws, apps } = setup();
    await ws.publishWorkflowByContent("grader-run", SEALED_WF);
    await ws.publishWorkflow("plain", "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] });
    const dir = await writeApp(fresh(), app("title: Chat\ngrants:\n  workflows: [grader-run]\n"));
    const refused = await apps.publish(dir, "chat", { surface: "ai", actor: "bot" });
    assert.equal(refused.ok, false);
    assert.match(refused.ok ? "" : refused.errors.join("\n"), /only a person may grant it to an app: say in your reply that chat needs "grader-run" granted .*app\/grant \{ name: "chat", workflow: "grader-run" \}/);

    await assert.rejects(apps.grant("chat", "plain"), /"plain" is not sealed/);
    await assert.rejects(apps.grant("chat", "nope"), /no workflow "nope"/);
    const g = await apps.grant("chat", "grader-run", { by: "alice", proposal: "p1" });
    assert.deepEqual(g, { workflow: "grader-run", at: new Date(0).toISOString(), by: "alice", proposal: "p1" });
    assert.ok((await apps.publish(dir, "chat", { surface: "ai", actor: "bot" })).ok, "granted: the builder's publish goes through");
    assert.deepEqual((await apps.get("chat"))!.granted, [g]);
    // Another app is not granted by it; automations stay refused.
    assert.equal((await apps.publish(dir, "other", { surface: "ai", actor: "bot" })).ok, false);
    const auto = await writeApp(fresh(), app("title: A\ngrants:\n  automations: [grader-run]\n"));
    assert.equal((await apps.publish(auto, "chat", { surface: "ai", actor: "bot" })).ok, false);

    assert.equal(await apps.revoke("chat", "grader-run"), true);
    assert.equal(await apps.revoke("chat", "grader-run"), false);
    assert.equal((await apps.publish(dir, "chat", { surface: "ai", actor: "bot" })).ok, false, "revoked: refused again");

    // A person's publish naming it IS their grant.
    assert.ok((await apps.publish(dir, "chat", { surface: "person", actor: "carol" })).ok);
    assert.deepEqual((await apps.grantsOf("chat")).map((x) => [x.workflow, x.by]), [["grader-run", "carol"]]);
    assert.equal(await apps.delete("chat"), true);
    assert.deepEqual(await apps.grantsOf("chat"), [], "a new app of the same name starts with none");
  });

  it("app/grant runs only as a proposal a person accepted, the decider recorded", async () => {
    const { ws, apps } = setup();
    await ws.publishWorkflowByContent("grader-run", SEALED_WF);
    const ctx = (extra: Record<string, unknown> = {}) =>
      ({ runId: "r", path: "p", emit: async () => {}, services: { apps }, actor: "dana", ...extra }) as unknown as StepContext<StrutCapabilities>;
    await assert.rejects(appGrant.run({ name: "chat", workflow: "grader-run" }, ctx()), /only as a proposal a person accepted/);
    assert.deepEqual(await apps.grantsOf("chat"), []);
    const out = (await appGrant.run({ name: "chat", workflow: "grader-run" }, ctx({ proposal: { id: "p9", by: { workflow: "orchestrator", runId: "1" } } }))) as Record<string, unknown>;
    assert.deepEqual(out, { app: "chat", workflow: "grader-run", at: new Date(0).toISOString(), by: "dana", proposal: "p9" });
    assert.equal(await apps.grantsOf("chat").then((l) => l.length), 1);
  });

  it("a model's publish keeps the grants.automations the active version holds, or less; a new one waits for a person's app/grant { automations }", async () => {
    // Gonza's Cybersecurity app, 2026-12-14: a rebuild holding the same 9
    // schedules as the live version was refused, and the job sent him code to
    // paste into his browser's console to POST /apps.
    const { ws, apps } = setup();
    await ws.publishWorkflowByContent("grader-run", SEALED_WF);
    for (const wf of ["acme/a", "acme/b", "acme/c", "acme/d", "acme/ops/x"]) await ws.publishWorkflow(wf, "v1", { steps: [{ id: "a", type: "log", config: { message: "x" } }] });
    const auto = async (list: string, extra = "") => writeApp(fresh(), app(`title: Ops\ngrants:\n  automations: ${list}\n${extra}`));
    const errs = (r: Awaited<ReturnType<AppsCapability["publish"]>>) => (r.ok ? "" : r.errors.join("\n"));
    // What a person published is what the model may keep.
    assert.ok((await apps.publish(await auto("[acme/a, acme/b, 'acme/ops/*']"), "ops", { surface: "person", actor: "gonza" })).ok);
    assert.ok((await apps.publish(await auto("[acme/a, acme/b, 'acme/ops/*']"), "ops", { surface: "ai", actor: "bot" })).ok, "unchanged: goes through");
    const narrower = await apps.publish(await auto("[acme/b, acme/ops/x, 'acme/ops/y/*']"), "ops", { surface: "ai", actor: "bot" });
    assert.ok(narrower.ok, `a subset, a glob covering the narrower entries: ${errs(narrower)}`);
    const active = (await ws.getApp("ops"))?.active;
    // Anything more is refused, naming only what is new, and how to ask.
    const wider = await apps.publish(await auto("[acme/b, acme/c, acme/d]"), "ops", { surface: "ai", actor: "bot" });
    assert.equal(wider.ok, false);
    assert.match(errs(wider), /^grants\.automations: "acme\/c", "acme\/d" — .*neither the active version of ops nor a person's grant covers them\. Ask for it with app\/grant \{ name: "ops", automations: \["acme\/c", "acme\/d"\] \}: a person approves it on a card/);
    assert.doesNotMatch(errs(wider), /POST \/apps/, "never sends anyone to the API");
    assert.equal((await ws.getApp("ops"))?.active, active, "nothing published");

    // A person's grant (app/grant's yes) covers it, and only that kind: no sealed workflow comes with it.
    await apps.grant("ops", "acme/c", { kind: "automations", by: "gonza", proposal: "p1" });
    await apps.grant("ops", "acme/d", { kind: "automations", by: "gonza", proposal: "p1" });
    await apps.grant("ops", "grader-run", { kind: "automations", by: "gonza" });
    assert.deepEqual((await apps.grantsOf("ops")).map((g) => [g.workflow, g.kind]), [["acme/c", "automations"], ["acme/d", "automations"], ["grader-run", "automations"]]);
    assert.ok((await apps.publish(await auto("[acme/b, acme/c, acme/d]"), "ops", { surface: "ai", actor: "bot" })).ok, "granted: goes through");
    const sealed = await apps.publish(await auto("[acme/b]", "  workflows: [grader-run]\n"), "ops", { surface: "ai", actor: "bot" });
    assert.match(errs(sealed), /grants\.workflows: "grader-run" is a sealed workflow/, "an automations grant lets no page run a sealed workflow");

    // Taken back by its kind.
    assert.equal(await apps.revoke("ops", "acme/c"), false, "no sealed-workflow grant of that name");
    assert.equal(await apps.revoke("ops", "acme/c", "automations"), true);
    assert.deepEqual((await apps.grantsOf("ops")).map((g) => g.workflow), ["acme/d", "grader-run"]);
  });

  it("app/grant { automations }: one card, an admin's, granting each workflow on the yes", async () => {
    const { apps } = setup();
    const ctx = (extra: Record<string, unknown> = {}) =>
      ({ runId: "r", path: "p", emit: async () => {}, services: { apps }, actor: "gonza", ...extra }) as unknown as StepContext<StrutCapabilities>;
    const cfg = appGrant.input.parse({ name: "ops", automations: ["acme/a", "acme/ops/*"] });
    assert.equal(appGrant.input.safeParse({ name: "ops", workflow: "orchestrator", automations: ["acme/a"] }).success, false, "one or the other");
    assert.equal(await appGrant.approver!(cfg, ctx()), "admin", "only an admin lets an app manage schedules");
    assert.equal(await appGrant.approver!(appGrant.input.parse({ name: "chat" }), ctx()), undefined, "the assistant's grant is unchanged");
    await assert.rejects(appGrant.run(cfg, ctx()), /only as a proposal a person accepted/);
    const out = await appGrant.run(cfg, ctx({ proposal: { id: "p7", by: { workflow: "job", runId: "1" } } }));
    assert.deepEqual(out, { app: "ops", automations: ["acme/a", "acme/ops/*"], at: new Date(0).toISOString(), by: "gonza", proposal: "p7" });
    assert.deepEqual((await apps.grantsOf("ops")).map((g) => [g.workflow, g.kind, g.proposal]), [["acme/a", "automations", "p7"], ["acme/ops/*", "automations", "p7"]]);
  });

  it("a protected step (proposal/decide): refused to a model's publish without an admin's grant, allowed once granted or already on the active version, and revocable", async () => {
    const { ws, apps } = setup();
    const withDecide = async (steps = "[proposal/list, proposal/get, proposal/decide]") =>
      writeApp(fresh(), app(`title: Canvas\ngrants:\n  steps: ${steps}\n`));
    const errs = (r: Awaited<ReturnType<AppsCapability["publish"]>>) => (r.ok ? "" : r.errors.join("\n"));

    // Only grantable protected steps take a `steps` grant.
    await assert.rejects(apps.grant("canvas", "exec", { kind: "steps", by: "ada" }), /not a protected step/);
    await assert.rejects(apps.grant("canvas", "graph/find", { kind: "steps", by: "ada" }), /not a protected step/);

    // A model's publish adding proposal/decide (directly or via glob) is refused until granted.
    const refused = await apps.publish(await withDecide(), "canvas", { surface: "ai", actor: "bot" });
    assert.equal(refused.ok, false);
    assert.match(errs(refused), /grants\.steps: "proposal\/decide" is a protected step.*app\/grant \{ name: "canvas", step: "proposal\/decide" \}/);
    const globRefused = await apps.publish(await withDecide("[proposal/*]"), "canvas", { surface: "ai", actor: "bot" });
    assert.equal(globRefused.ok, false);
    assert.match(errs(globRefused), /grants\.steps: "proposal\/decide" is a protected step/);

    // Once granted by an admin, the model's publish goes through; revoking blocks it again.
    await apps.grant("canvas", "proposal/decide", { kind: "steps", by: "ada", proposal: "p2" });
    assert.deepEqual((await apps.grantsOf("canvas")).map((g) => [g.workflow, g.kind, g.proposal]), [["proposal/decide", "steps", "p2"]]);
    assert.ok((await apps.publish(await withDecide(), "canvas", { surface: "ai", actor: "bot" })).ok);
    assert.equal(await apps.revoke("canvas", "proposal/decide"), false, "wrong kind");
    assert.equal(await apps.revoke("canvas", "proposal/decide", "steps"), true);
    assert.deepEqual(await apps.grantsOf("canvas"), []);
    // Already on the active version: a subsequent AI edit keeping it still publishes (runtime still enforces the grant).
    assert.ok((await apps.publish(await withDecide(), "canvas", { surface: "ai", actor: "bot" })).ok);
    // A person's publish naming proposal/decide does not implicitly grant it: an explicit step grant is required.
    assert.ok((await apps.publish(await withDecide(), "canvas", { surface: "person", actor: "ada" })).ok);
    assert.deepEqual(await apps.grantsOf("canvas"), []);
    assert.ok(await ws.getApp("canvas"));
  });

  it("app/grant { step }: an admin's card, granting a protected step on the yes", async () => {
    const { apps } = setup();
    const ctx = (extra: Record<string, unknown> = {}) =>
      ({ runId: "r", path: "p", emit: async () => {}, services: { apps }, actor: "ada", ...extra }) as unknown as StepContext<StrutCapabilities>;
    const cfg = appGrant.input.parse({ name: "stadeum/canvas/canvas", step: "proposal/decide" });
    assert.equal(appGrant.input.safeParse({ name: "x", workflow: "orchestrator", step: "proposal/decide" }).success, false, "one kind per card");
    assert.equal(appGrant.input.safeParse({ name: "x", automations: ["a"], step: "proposal/decide" }).success, false, "one kind per card");
    assert.equal(await appGrant.approver!(cfg, ctx()), "admin", "only an admin lets an app decide proposals");
    await assert.rejects(appGrant.run(cfg, ctx()), /only as a proposal a person accepted/);
    const out = await appGrant.run(cfg, ctx({ proposal: { id: "p8", by: { workflow: "orchestrator", runId: "1" } } }));
    assert.deepEqual(out, { app: "stadeum/canvas/canvas", step: "proposal/decide", at: new Date(0).toISOString(), by: "ada", proposal: "p8" });
    assert.deepEqual((await apps.grantsOf("stadeum/canvas/canvas")).map((g) => [g.workflow, g.kind, g.proposal]), [["proposal/decide", "steps", "p8"]]);
  });
});

describe("the app/* steps", () => {
  const ctxFor = (apps: AppsCapability, dataDir: string, extra: Record<string, unknown> = {}) =>
    ({ runId: "run-1", path: "wf/s", emit: async () => {}, services: { apps, dataDir, artifacts: fileArtifactsCapability(join(dataDir, "artifacts")) }, actor: "bot", ...extra }) as unknown as StepContext<StrutCapabilities>;

  it("resolve paths inside the job's directory (or the run's), scaffold, build, publish stamped ai, list and get", async () => {
    const { ws, apps, dataDir } = setup();
    const ctx = ctxFor(apps, dataDir, { job: "job-1" });
    const made = (await appInit.run({ path: "apps/tracker" }, ctx)) as { path: string };
    assert.equal(made.path, join(dataDir, "jobs", "job-1", "apps", "tracker"));
    await assert.rejects(appInit.run({ path: "../elsewhere" }, ctx), /leaves the job's directory/);
    await assert.rejects(appInit.run({ path: "/tmp/elsewhere" }, ctx), /leaves the job's directory/);
    const built = (await appBuild.run({ path: "apps/tracker" }, ctx)) as { ok: boolean };
    assert.equal(built.ok, true);
    const published = (await appPublish.run({ name: "tracker", path: "apps/tracker" }, ctx)) as { ok: boolean; version: string };
    assert.deepEqual([published.ok, published.version], [true, "v1"]);
    assert.deepEqual([(await ws.getApp("tracker"))?.publisher, (await ws.getApp("tracker"))?.owner], ["ai", "bot"]);
    assert.deepEqual(((await appList.run({}, ctx)) as { apps: Array<{ name: string }> }).apps.map((a) => a.name), ["tracker"]);
    assert.equal(((await appGet.run({ name: "tracker" }, ctx)) as { stale: boolean }).stale, false);
    await assert.rejects(appGet.run({ name: "nope" }, ctx), /not found/);
    // A tab: the record's flag, read back on the listing; unknown names refused.
    // Pinning holds the app at the version it shows (plans/app-releases.md), by the run's actor.
    assert.deepEqual(await appPin.run({ name: "tracker", pinned: true }, ctx), { name: "tracker", pinned: true, live: "r1", release: "r1" });
    assert.equal((await ws.getApp("tracker"))?.releases?.[0]?.by, "bot");
    assert.deepEqual(await appPin.run({ name: "tracker", pinned: true }, ctx), { name: "tracker", pinned: true, live: "r1" }, "already held: no second release");
    assert.equal(((await appList.run({}, ctx)) as { apps: Array<{ pinned?: boolean }> }).apps[0]?.pinned, true);
    assert.equal(((await appGet.run({ name: "tracker" }, ctx)) as { pinned?: boolean }).pinned, true);
    assert.deepEqual(await appPin.run({ name: "tracker", pinned: false }, ctx), { name: "tracker", pinned: false, live: "r1" }, "unpinning leaves what is live alone");
    assert.equal(((await appList.run({}, ctx)) as { apps: Array<{ pinned?: boolean }> }).apps[0]?.pinned, undefined);
    await assert.rejects(appPin.run({ name: "nope", pinned: true }, ctx), /not found/);
    const co = (await appCheckout.run({ name: "tracker", path: "apps/tracker-2" }, ctx)) as { path: string };
    assert.ok(existsSync(join(co.path, "app.yaml")));

    // `job` names another job's directory; a paid grant is refused from here.
    const other = ctxFor(apps, dataDir, { job: "job-2" });
    await appInit.run({ path: "proto" }, other);
    await writeFile(join(dataDir, "jobs", "job-2", "proto", "app.yaml"), "title: Proto\ngrants:\n  steps: [llm]\n");
    const refused = (await appPublish.run({ name: "proto", path: "proto", job: "job-2" }, ctx)) as { ok: boolean; errors: string[] };
    assert.equal(refused.ok, false);
    assert.match(refused.errors[0]!, /paid or shell-shaped/);

    // The job's directory ITSELF is no app's: everything in it would be part of every version.
    await assert.rejects(appInit.run({ path: "." }, ctx), /is the job's directory itself/);
    await assert.rejects(appPublish.run({ name: "root", path: "" }, ctx), /is the job's directory itself/);
    await assert.rejects(appBuild.run({ path: "apps/.." }, ctx), /is the job's directory itself/);
    assert.equal(((await appGet.run({ path: "." }, ctx)) as { missing: boolean }).missing, false, "app/get may read it back");
    // app/look takes a directory or a version, never both.
    assert.equal(appLook.input.safeParse({ name: "tracker", path: "apps/tracker", version: "v1" }).success, false);
    assert.equal(appLook.input.safeParse({ name: "tracker", path: "apps/tracker" }).success, true);

    // No job: the run's artifact directory; with neither, an absolute path.
    const runCtx = ctxFor(apps, dataDir);
    assert.equal(((await appInit.run({ path: "apps/x" }, runCtx)) as { path: string }).path, join(dataDir, "artifacts", "run-1", "apps", "x"));
    const bare = { services: { apps }, runId: "r" } as unknown as StepContext<StrutCapabilities>;
    await assert.rejects(appInit.run({ path: "relative" }, bare), /must be absolute/);
    assert.equal(((await appInit.run({ path: fresh("abs") }, bare)) as { template: string }).template, "default");
    await assert.rejects(appList.run({}, { services: {} } as unknown as StepContext<StrutCapabilities>), /need the apps capability/);
  });
});

describe("the link rule in the app/* steps (src/links.ts)", () => {
  const ctxFor = (apps: AppsCapability, dataDir: string, job: string) =>
    ({ runId: "run-1", path: "wf/s", emit: async () => {}, services: { apps, dataDir }, actor: "bot", job }) as unknown as StepContext<StrutCapabilities>;

  it("an app folder that is a link out of the job's folder is refused; one inside works", async () => {
    const { apps, dataDir } = setup();
    const ctx = ctxFor(apps, dataDir, "job-1");
    const jobDir = join(dataDir, "jobs", "job-1");
    const outside = fresh("outside");
    await mkdir(join(jobDir, "apps"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(jobDir, "apps", "out"));
    await assert.rejects(appInit.run({ path: "apps/out" }, ctx), /leads outside the folder through a link/);
    await assert.rejects(appInit.run({ path: "apps/out/sub" }, ctx), /leads outside the folder through a link/);
    assert.deepEqual(await readdir(outside), [], "nothing written there");
    await symlink(".", join(jobDir, "here"));
    await assert.rejects(appInit.run({ path: "here" }, ctx), /is the job's directory itself/);
    await mkdir(join(jobDir, "real"));
    await symlink("../real", join(jobDir, "apps", "in"));
    const made = (await appInit.run({ path: "apps/in" }, ctx)) as { path: string };
    assert.equal(made.path, join(jobDir, "real"));
    assert.equal(((await appBuild.run({ path: "apps/in" }, ctx)) as { ok: boolean }).ok, true);
  });

  it("a publish copies no link: one inside becomes its file, one out is refused, or left out where the build never reads", async () => {
    const { apps, dataDir } = setup();
    const ctx = ctxFor(apps, dataDir, "job-2");
    const jobDir = join(dataDir, "jobs", "job-2");
    await appInit.run({ path: "apps/site" }, ctx);
    await writeFile(join(dataDir, "secrets.json"), '{"KEY":"s3cret"}');
    const site = join(jobDir, "apps", "site");
    await mkdir(join(site, "notes"));
    await writeFile(join(site, "notes", "plan.md"), "plan");
    await symlink("plan.md", join(site, "notes", "latest.md"));
    await symlink("notes", join(site, "docs"));
    await symlink(join(dataDir, "secrets.json"), join(site, ".env"));
    const published = (await appPublish.run({ name: "site", path: "apps/site" }, ctx)) as { ok: boolean; version: string; errors?: string[] };
    assert.ok(published.ok, published.errors?.join("\n"));
    const at = (await apps.versionDir("site"))!.path;
    assert.equal(await readFile(join(at, "notes", "latest.md"), "utf8"), "plan");
    assert.equal((await lstat(join(at, "notes", "latest.md"))).isSymbolicLink(), false, "copied as its file");
    for (const gone of [".env", "docs"]) assert.ok(!existsSync(join(at, gone)), `${gone} is left out`);
    // A link out anywhere the build reads refuses the publish, and nothing of it is read.
    for (const where of [["notes", "leak.json"], ["public", "leak.json"]]) {
      await mkdir(join(site, where[0]!), { recursive: true });
      await symlink(join(dataDir, "secrets.json"), join(site, ...where));
      const refused = (await appPublish.run({ name: "site", path: "apps/site" }, ctx)) as { ok: boolean; errors: string[] };
      assert.equal(refused.ok, false);
      assert.match(refused.errors.join("\n"), new RegExp(`"${where.join("/")}" leads outside the folder through a link`));
      assert.ok(!JSON.stringify(refused).includes("s3cret"));
      await rm(join(site, ...where));
    }
  });
});

describe("the /apps routes", () => {
  const KEY = "apps-key";
  const auth = { headers: { authorization: `Bearer ${KEY}` } };

  it("a page behind an app it imports is built again at boot, and once that app is published", async () => {
    const dataDir = fresh("stale");
    const workspace = new FileWorkspaceStore(dataDir);
    const ui = (text: string) => ({ "app.yaml": "title: UI\n", "src/index.ts": `export const PILL = "${text}";\n`, "src/App.tsx": "export default () => null;\n" });
    // Left behind while this strut was down: published with nothing to rebuild it.
    const before = createApps({ workspace, kit, getRegistry: () => REGISTRY });
    const importer = app("title: Importer\n", 'import { PILL } from "acme/ui";\nexport default function App() { return <p>{PILL}</p>; }\n');
    for (const [name, files] of [["acme/ui", ui("pill-one")], ["importer", importer], ["acme/ui", ui("pill-two")]] as const) {
      assert.ok((await before.publish(await writeApp(fresh(), files), name, { surface: "person" })).ok);
    }
    const doc = () => readFile(join(dataDir, "apps", "importer", "v1", "dist", "index.html"), "utf8").catch(() => "");
    const shows = async (text: string) => {
      for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if ((await doc()).includes(text)) return;
      assert.fail(`the page never showed ${text}`);
    };
    assert.match(await doc(), /pill-one/);
    const strut = await createStrut({ workspace, store: new MemoryRunStore(), kit, scheduler: false, enableChat: false, serveUi: false, views: false, earnings: false });
    try {
      await shows("pill-two");
      const res = await strut.app.request("/apps", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "acme/ui", files: ui("pill-three") }) });
      assert.equal(res.status, 201, await res.text());
      await shows("pill-three");
    } finally {
      await strut.close();
    }
  });

  it("publish from a files map, read back, serve the document with its token, roll back, delete", async () => {
    const dataDir = fresh("http");
    const strut = await createStrut({ workspace: new FileWorkspaceStore(dataDir), store: new MemoryRunStore(), kit, scheduler: false, enableChat: false, serveUi: false, views: false, earnings: false });
    const savedKey = process.env["STRUT_API_KEY"];
    try {
      const files: Record<string, string | { base64: string }> = {};
      for (const rel of await treeFiles(FIXTURE)) {
        const bytes = await readFile(join(FIXTURE, rel));
        files[rel] = rel.endsWith(".svg") ? { base64: bytes.toString("base64") } : bytes.toString("utf8");
      }
      // The key rides on every publish; before it is configured the header is ignored (dev mode), as is the actor.
      const post = (body: unknown) => strut.app.request("/apps", { method: "POST", headers: { "content-type": "application/json", "x-strut-actor": "alice", ...auth.headers }, body: JSON.stringify(body) });

      const bad = await post({ name: "hello", files: { ...files, "src/lib/greet.ts": 'export const greet = (w: string) => eval(w);\n' } });
      assert.equal(bad.status, 400);
      const badBody = (await bad.json()) as { error: string; errors: string[] };
      assert.match(badBody.errors[0]!, /src\/lib\/greet\.ts:1: calls eval/);
      assert.equal((await post({ files })).status, 400, "name required");
      assert.equal((await post({ name: "x@v1", files })).status, 400, "a bad name");
      assert.equal((await post({ name: "hello" })).status, 400, "files required");

      const ok = await post({ name: "hello", files });
      const okText = await ok.text();
      assert.equal(ok.status, 201, okText);
      const published = JSON.parse(okText) as { ok: boolean; name: string; version: string; changed: boolean; hash: string };
      assert.deepEqual([published.ok, published.name, published.version, published.changed], [true, "hello", "v1", true]);
      // A person's door: paid grants are accepted (§9).
      const paid = await post({ name: "paid", files: { ...files, "app.yaml": "title: Paid\ngrants:\n  steps: [llm, exec]\n" } });
      assert.equal(paid.status, 201, await paid.text());

      const list = (await (await strut.app.request("/apps")).json()) as { apps: Array<{ name: string; title: string; activeVersion: string }> };
      assert.deepEqual(list.apps.map((a) => [a.name, a.title, a.activeVersion]), [["hello", "Hello", "v1"], ["paid", "Paid", "v1"]]);
      const view = (await (await strut.app.request("/apps/hello")).json()) as { version: string; stale: boolean; files: string[]; build: { kit: { name: string } }; owner: string };
      assert.deepEqual([view.version, view.stale, view.build.kit.name, view.owner], ["v1", false, "@strut/kit", undefined]);
      assert.ok(view.files.includes("dist/index.html"));
      assert.equal((await strut.app.request("/apps/hello?version=v9")).status, 404);
      assert.equal((await strut.app.request("/apps/nope")).status, 404);
      const versions = (await (await strut.app.request("/apps/hello/versions")).json()) as { active: string; versions: Record<string, { hash: string }> };
      assert.equal(versions.active, "v1");
      assert.equal(versions.versions["v1"]?.hash, published.hash);

      // Dev mode: no token is minted — nothing to attenuate.
      const open = (await (await strut.app.request("/apps/hello/v1/files")).json()) as Record<string, unknown>;
      assert.equal("token" in open, false);

      process.env["STRUT_API_KEY"] = KEY;
      const listed = (await (await strut.app.request("/apps/hello/v1/files", auth)).json()) as { files: string[]; token: string; hash: string };
      assert.equal(listed.hash, published.hash);
      assert.equal(listed.token, fileToken({ kind: "app", id: "hello@v1" }));
      const t = encodeURIComponent(listed.token);
      const status = async (path: string) => (await strut.app.request(path)).status;

      // The document, by token: the token in its meta, scripts allowed.
      const page = await strut.app.request(`/apps/hello/v1/files/dist/index.html?t=${t}`);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get("content-security-policy"), "sandbox allow-scripts");
      assert.equal(page.headers.get("x-content-type-options"), "nosniff");
      const html = await page.text();
      // The app's IDENTITY (auth.ts `appIdentity`): the scope, then the token — what step_run reads the app off.
      assert.ok(html.includes(`<meta name="strut-app-token" content="app:hello@v1.${listed.token}">`), "the identity written in as served");
      assert.ok(html.includes('<script type="module">'));
      assert.ok(!(await readFile(join(dataDir, "apps", "hello", "v1", "dist", "index.html"), "utf8")).includes(listed.token), "dist/ holds no credential");
      // Kept by the host, asked again: the same version served twice is the same tag, and a 304 when it is current.
      const etag = page.headers.get("etag")!;
      assert.match(etag, /^"[0-9a-f]{32}"$/);
      assert.equal(page.headers.get("cache-control"), "private, no-cache");
      const asked = await strut.app.request(`/apps/hello/v1/files/dist/index.html?t=${t}`, { headers: { "if-none-match": `W/${etag}` } });
      assert.equal(asked.status, 304);
      assert.equal(await asked.text(), "");
      assert.equal(asked.headers.get("etag"), etag);
      assert.equal((await strut.app.request(`/apps/hello/v1/files/dist/index.html?t=${t}`, { headers: { "if-none-match": '"other"' } })).status, 200);
      // By key: no meta, no script.
      const keyed = await strut.app.request(`/apps/hello/v1/files/dist/index.html?key=${KEY}`);
      assert.equal(keyed.status, 200);
      assert.equal(keyed.headers.get("content-security-policy"), "sandbox");
      assert.ok(!(await keyed.text()).includes('<meta name="strut-app-token"'), "no token meta at all (the kit's code names the meta, which is fine)");
      // Another file by token; a token for another app or version, a tampered one, a traversal: refused.
      assert.equal(await status(`/apps/hello/v1/files/src/App.tsx?t=${t}`), 200);
      assert.equal(await status(`/apps/hello/v1/files?t=${t}`), 200);
      assert.equal(await status(`/apps/paid/v1/files/dist/index.html?t=${t}`), 401);
      assert.equal(await status(`/apps/hello/v2/files/dist/index.html?t=${t}`), 401);
      assert.equal(await status(`/apps/hello/v1/files/dist/index.html?t=${t}x`), 401);
      assert.equal(await status(`/apps/hello/v1/files/dist/index.html`), 401);
      assert.equal((await strut.app.request(`/apps/hello/v1/files/..%2F..%2Fpaid%2Fv1%2Fapp.yaml?key=${KEY}`)).status, 400);
      assert.equal((await strut.app.request(`/apps/hello/v1/files/dist/index.html?t=${t}&key=${KEY}`)).status, 200, "a good token beside the key");
      assert.equal((await strut.app.request(`/apps/paid/v1/files/dist/index.html?t=${t}&key=${KEY}`)).status, 401, "a bad token is refused even with the key");
      assert.equal((await strut.app.request(`/apps/hello/v1/files/nope.txt?t=${t}`)).status, 404);

      // A name with a slash, encoded in the URL; its scope is the decoded name.
      const kitPost = await post({ name: "acme/ui", files: { "app.yaml": "title: UI\n", "src/index.ts": 'export const X = 1;\n', "src/App.tsx": "export default () => null;\n" } });
      assert.equal(kitPost.status, 201, await kitPost.text());
      assert.equal((await strut.app.request("/apps/acme%2Fui", auth)).status, 200);
      const kitListed = (await (await strut.app.request("/apps/acme%2Fui/v1/files", auth)).json()) as { token: string };
      assert.equal(kitListed.token, fileToken({ kind: "app", id: "acme/ui@v1" }));
      assert.equal(await status(`/apps/acme%2Fui/v1/files/app.yaml?t=${encodeURIComponent(kitListed.token)}`), 200);

      // A second version, rollback, delete (the files stay).
      const v2 = await strut.app.request("/apps", { method: "POST", headers: { "content-type": "application/json", ...auth.headers }, body: JSON.stringify({ name: "hello", files: { ...files, "app.yaml": "title: Hello two\n" } }) });
      assert.equal(v2.status, 201);
      assert.equal(((await v2.json()) as { version: string }).version, "v2");
      assert.equal(((await (await strut.app.request("/apps/hello", auth)).json()) as { version: string }).version, "v2");
      // PUT …/active (plans/app-releases.md §1.2): a version PROMOTES — a release, the app held at it.
      const active = (body: unknown) => strut.app.request("/apps/hello/active", { method: "PUT", headers: { "content-type": "application/json", "x-strut-actor": "alice", ...auth.headers }, body: JSON.stringify(body) });
      const back = await active({ version: "v1" });
      assert.equal(back.status, 200);
      const promoted = (await back.json()) as { active: string; live: string; release: { id: string; version: string; by: string; lock: object } };
      assert.deepEqual([promoted.active, promoted.live, promoted.release.id, promoted.release.version, promoted.release.by], ["v1", "r1", "r1", "v1", "alice"]);
      assert.equal(((await (await strut.app.request("/apps/hello", auth)).json()) as { version: string }).version, "v1");
      const held = (await (await strut.app.request("/apps/hello/versions", auth)).json()) as { active: string; live: string; releases: Array<{ id: string; lock: object }>; behind: unknown[] };
      assert.deepEqual([held.active, held.live, held.releases.map((r) => r.id), "lock" in held.releases[0]!, held.behind], ["v1", "r1", ["r1"], true, []]);
      const heldView = (await (await strut.app.request("/apps/hello", auth)).json()) as { live: string; releases: object[] };
      assert.deepEqual([heldView.live, "lock" in heldView.releases[0]!], ["r1", false]);
      assert.equal((await (await strut.app.request("/apps", auth)).json() as { apps: Array<{ name: string; live?: string }> }).apps.find((a) => a.name === "hello")?.live, "r1");
      // Held, a publish is a draft.
      const v3 = await strut.app.request("/apps", { method: "POST", headers: { "content-type": "application/json", ...auth.headers }, body: JSON.stringify({ name: "hello", files: { ...files, "app.yaml": "title: Hello three\n" } }) });
      const v3Body = (await v3.json()) as { version: string; live: boolean; liveVersion: string };
      assert.deepEqual([v3.status, v3Body.version, v3Body.live, v3Body.liveVersion], [201, "v3", false, "v1"]);
      assert.equal(((await (await strut.app.request("/apps/hello", auth)).json()) as { version: string }).version, "v1");
      // Promote the draft, roll back to r1, follow latest.
      assert.equal(((await (await active({ version: "v3" })).json()) as { live: string }).live, "r2");
      const rolled = (await (await active({ release: "r1" })).json()) as { active: string; live: string; release?: unknown };
      assert.deepEqual([rolled.active, rolled.live, rolled.release], ["v1", "r1", undefined]);
      assert.deepEqual(await (await active({ version: "latest" })).json(), { ok: true, name: "hello", active: "v3", live: "latest" });
      assert.equal((await active({ version: "v9" })).status, 404);
      assert.equal((await active({ release: "r9" })).status, 404);
      assert.equal((await active({})).status, 400);
      assert.equal((await active({ version: "v1", release: "r1" })).status, 400);
      assert.equal((await strut.app.request("/apps/nope/active", { method: "PUT", headers: { "content-type": "application/json", ...auth.headers }, body: JSON.stringify({ version: "v1" }) })).status, 404);
      await active({ release: "r1" });

      // Pinned as a tab: the record's flag on GET /apps, /apps/:name and /versions; a bad body 400, an unknown app 404.
      const pin = (name: string, body: unknown) => strut.app.request(`/apps/${name}/pin`, { method: "PUT", headers: { "content-type": "application/json", ...auth.headers }, body: JSON.stringify(body) });
      const pinned = await pin("hello", { pinned: true });
      assert.equal(pinned.status, 200);
      assert.deepEqual(await pinned.json(), { ok: true, name: "hello", pinned: true, live: "r1" }, "held already: pinning makes no release");
      const tabs = (await (await strut.app.request("/apps", auth)).json()) as { apps: Array<{ name: string; pinned?: boolean }> };
      assert.deepEqual(tabs.apps.filter((a) => a.pinned).map((a) => a.name), ["hello"]);
      assert.equal(((await (await strut.app.request("/apps/hello", auth)).json()) as { pinned?: boolean }).pinned, true);
      assert.equal(((await (await strut.app.request("/apps/hello/versions", auth)).json()) as { pinned?: boolean }).pinned, true);
      assert.equal((await pin("hello", {})).status, 400);
      assert.equal((await pin("hello", { pinned: "yes" })).status, 400);
      assert.equal((await pin("nope", { pinned: true })).status, 404);
      const kitPinned = await pin("acme%2Fui", { pinned: true });
      assert.equal(kitPinned.status, 200, "a name with a slash");
      const kitBody = (await kitPinned.json()) as { live: string; release: { id: string; version: string; by: string } };
      assert.deepEqual([kitBody.live, kitBody.release.id, kitBody.release.version], ["r1", "r1", "v1"], "following latest, pinning holds it at the version it shows");
      assert.equal((await pin("acme%2Fui", { pinned: false })).status, 200);
      assert.equal(((await (await strut.app.request("/apps/acme%2Fui", auth)).json()) as { pinned?: boolean }).pinned, undefined);
      assert.equal((await strut.app.request("/apps/hello", { method: "DELETE", ...auth })).status, 200);
      assert.equal((await strut.app.request("/apps/hello", auth)).status, 404);
      assert.equal((await strut.app.request("/apps/hello", { method: "DELETE", ...auth })).status, 404);
      assert.ok(existsSync(join(dataDir, "apps", "hello", "v1", "dist", "index.html")), "the files are kept");
      assert.equal(await status(`/apps/hello/v1/files/dist/index.html?t=${t}`), 404, "but nothing points at them");
    } finally {
      if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
      else process.env["STRUT_API_KEY"] = savedKey;
      await strut.close();
    }
  });
});
