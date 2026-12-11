/**
 * An app's task types (`tasks:` in app.yaml, src/tasks/app-types.ts): what
 * a manifest may declare, what a build refuses, and what an install makes,
 * updates and reports missing — through a package, as a box gets them.
 */
import { afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { KitLocation } from "../apps/kit.js";
import { parseManifest } from "../apps/manifest.js";
import { createStrut, type Strut } from "../createStrut.js";
import type { InstalledPackage } from "../packages/installed.js";
import { MemoryRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { WorkspaceManager } from "../workspace.js";
import { appTaskTypeProblems, appTypesMissing, packageTaskProblems } from "./app-types.js";
import type { TaskType } from "./task-store.js";

const manifest = (yaml: string) => {
  const r = parseManifest(yaml);
  if (!r.ok) throw new Error(r.errors.join("\n"));
  return r.manifest;
};

const DRIVE = `title: Mower rescue
grants:
  steps: [task/*]
tasks:
  mower-rescue:
    title: Mower rescue
    intro: Drive a stuck mower free.
    answer: { type: object, properties: { freed: { type: boolean } }, required: [freed] }
    pick: true
    leaseSeconds: 900
`;

describe("an app's task types: the manifest and the build's check", () => {
  it("takes the app's fields and refuses an admin's, naming both", () => {
    assert.ok(manifest(DRIVE).tasks?.["mower-rescue"]?.pick);
    const r = parseManifest(`title: X\ntasks:\n  t:\n    paySats: 5\n    open: true\n`);
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.errors.join("\n") : "", /tasks\.t: paySats, open: an app declares a task type's title, intro, answer, attachments, pick, leaseSeconds, withinHours — whether it is on, who takes it and what it pays are an admin's/);
  });

  it("checks each field as task/set-type does, the grants a worker's page needs, and a name another app holds", () => {
    const bad = manifest(`title: X\ntasks:\n  Bad_Name: {}\n  t:\n    answer: { type: object, properties: { a: { type: string, pattern: "x" } } }\n    leaseSeconds: 0\n`);
    const problems = appTaskTypeProblems(bad, [], "acme/x");
    assert.ok(problems.some((p) => /grants\.steps needs task\/next and task\/submit/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /^app\.yaml: tasks\.Bad_Name: a task type's name is lowercase/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /^app\.yaml: tasks\.t\.answer: /.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /^app\.yaml: tasks\.t\.leaseSeconds: /.test(p)), problems.join("\n"));

    const types = [{ name: "mower-rescue", app: "acme/other" }];
    assert.deepEqual(appTaskTypeProblems(manifest(DRIVE), types, "acme/teleop/drive"), ["app.yaml: tasks.mower-rescue: the task type mower-rescue is the app acme/other's — give this app's type another name"]);
    assert.deepEqual(appTaskTypeProblems(manifest(DRIVE), [{ name: "mower-rescue", app: "acme/teleop/drive" }], "acme/teleop/drive"), [], "its own type");
    assert.deepEqual(appTaskTypeProblems(manifest(DRIVE), types), [], "a directory with no name yet is not held to the names");
  });

  it("reports a declared type missing until it is here and turned on", () => {
    const m = manifest(DRIVE);
    assert.equal(appTypesMissing([manifest("title: X\n"), null], []), undefined, "nothing declared");
    assert.deepEqual(appTypesMissing([m], []), ["mower-rescue"]);
    assert.deepEqual(appTypesMissing([m], [{ name: "mower-rescue", enabled: false }]), ["mower-rescue"]);
    assert.deepEqual(appTypesMissing([m], [{ name: "mower-rescue", enabled: true }]), []);
    assert.equal(appTypesMissing([manifest(ON_PACKAGE)], []), undefined, "an app on a package: its kinds of work are the package's");
  });
});

/** The drive app on a package: its page's work is acme/work's (`worker:`),
 *  and it writes fields strut's task store does not take. */
const ON_PACKAGE = DRIVE.replace("grants:\n  steps: [task/*]", "worker: acme/work").replace("    leaseSeconds: 900\n", "    leaseSeconds: 900\n    keep: true\n    start: acme/teleop/rescue\n");

describe("an app on a package: its kinds of work are that package's", () => {
  it("passes its block on as written, where an app on the task store is held to the task store's fields", () => {
    assert.deepEqual(manifest(ON_PACKAGE).tasks?.["mower-rescue"], {
      title: "Mower rescue",
      intro: "Drive a stuck mower free.",
      answer: { type: "object", properties: { freed: { type: "boolean" } }, required: ["freed"] },
      pick: true,
      leaseSeconds: 900,
      keep: true,
      start: "acme/teleop/rescue",
    });
    const r = parseManifest(ON_PACKAGE.replace("worker: acme/work\n", ""));
    assert.equal(r.ok, false);
    assert.match(!r.ok ? r.errors.join("\n") : "", /^app\.yaml: tasks\.mower-rescue: keep, start: an app declares a task type's title, intro/);
    // The fields strut knows are still the shapes it knows.
    assert.equal(parseManifest(ON_PACKAGE.replace("leaseSeconds: 900", "leaseSeconds: soon")).ok, false);
  });

  it("builds only where that package answers human here and takes them", () => {
    const m = manifest(ON_PACKAGE);
    assert.deepEqual(packageTaskProblems(m, { package: "acme/work", ask: "acme/work/ask", settled: "acme/work/settled", declare: "acme/work/declare" }), []);
    assert.deepEqual(packageTaskProblems(m, { package: "acme/work", ask: "acme/work/ask", settled: "acme/work/settled" }), [
      "app.yaml: tasks: this app's work is acme/work's (worker:), which takes no kinds of work an app declares: it names no step that takes them (provides.human.declare)",
    ]);
    for (const provider of [undefined, { package: "acme/other", ask: "acme/other/ask", settled: "acme/other/settled", declare: "acme/other/declare" }]) {
      assert.deepEqual(packageTaskProblems(m, provider), ["app.yaml: tasks: this app's work is acme/work's (worker:), which takes no kinds of work an app declares: it does not answer the human step here (provides.human)"]);
    }
    assert.deepEqual(packageTaskProblems(manifest("title: X\nworker: acme/work\n"), undefined), [], "nothing declared");
  });
});

describe("an app's task types, installed with its package", () => {
  let kit: KitLocation;
  let root: string;
  let strut: Strut;
  before(async () => {
    kit = await kitForTests();
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-app-types-"));
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "workspace")),
      store: new MemoryRunStore(),
      kit,
      serveUi: false,
      scheduler: false,
      enableChat: false,
      systemWorkflows: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      job: false,
      orchestrator: false,
      builder: false,
      views: false,
      concepts: false,
      stt: false,
    });
  });
  afterEach(async () => {
    await strut.close?.();
    await rm(root, { recursive: true, force: true });
  });

  const release = async (version: string, app: Record<string, string>, pkg = "acme/teleop") => {
    const dir = join(root, "src", `${pkg.replace("/", "-")}-${version}`);
    const files: Record<string, string> = { "strut.yaml": `package: ${pkg}\nversion: ${version}\n`, "apps/drive/src/App.tsx": "export default () => null;\n", ...app };
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    return `file:${dir}`;
  };
  const type = async (name: string) => ((await (await strut.app.request("/tasks/types")).json()) as { types: TaskType[] }).types.find((t) => t.name === name);
  const listed = async () => ((await (await strut.app.request("/packages")).json()) as { packages: InstalledPackage[] }).packages[0]!;
  const put = (name: string, body: unknown) => strut.app.request(`/tasks/types/${name}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("makes the type turned off and invite-only, reports it missing until an admin turns it on, and an update changes the app's fields alone", async () => {
    const first = await strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": DRIVE }), { door: "distro" });
    assert.deepEqual(first.missing.types, ["mower-rescue"]);
    assert.ok(first.warnings.some((w) => /^the app acme\/teleop\/drive: tasks: mower-rescue made turned off — an admin turns it on in the Workers app/.test(w)), first.warnings.join("\n"));
    const made = (await type("mower-rescue"))!;
    assert.equal(made.app, "acme/teleop/drive");
    assert.equal(made.enabled, false);
    assert.equal(made.open, false, "invite-only until an admin opens it");
    assert.equal(made.title, "Mower rescue");
    assert.equal(made.pick, true);
    assert.equal(made.leaseSeconds, 900);
    assert.deepEqual(made.answer, { type: "object", properties: { freed: { type: "boolean" } }, required: ["freed"] });
    assert.equal(made.paySats, undefined, "unpaid");
    assert.deepEqual((await listed()).missing?.types, ["mower-rescue"]);

    // The admin turns it on, opens it and sets what a run may pay.
    assert.equal((await put("mower-rescue", { ...made, enabled: true, open: true, limits: { adjustSats: 270 } })).status, 200);
    assert.deepEqual((await listed()).missing?.types, []);

    // 1.1 rewords the intro and lets a lease run longer: those change, the admin's stay.
    await strut.packages.install(await release("1.1.0", { "apps/drive/app.yaml": DRIVE.replace("Drive a stuck mower free.", "Drive it free.").replace("900", "1200") }), { door: "distro" });
    const updated = (await type("mower-rescue"))!;
    assert.equal(updated.intro, "Drive it free.");
    assert.equal(updated.leaseSeconds, 1200);
    assert.equal(updated.enabled, true);
    assert.equal(updated.open, true);
    assert.deepEqual(updated.limits, { adjustSats: 270 });
    assert.equal(updated.pick, true);

    // 1.2 changes the app but none of the type's fields: the type is not written.
    await strut.packages.install(await release("1.2.0", { "apps/drive/app.yaml": DRIVE.replace("Drive a stuck mower free.", "Drive it free.").replace("900", "1200").replace("title: Mower rescue\ngrants", "title: Mower rescue!\ngrants") }), { door: "distro" });
    assert.equal((await type("mower-rescue"))!.changedAt, updated.changedAt);
  });

  it("refuses an app that declares another app's type, or whose page cannot take its tasks", async () => {
    await strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": DRIVE }), { door: "distro" });
    await assert.rejects(
      strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": DRIVE }, "acme/copycat"), { door: "distro" }),
      /the app acme\/copycat\/drive — app\.yaml: tasks\.mower-rescue: the task type mower-rescue is the app acme\/teleop\/drive's/,
    );
    await assert.rejects(
      strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": DRIVE.replace("steps: [task/*]", "steps: [task/list]").replace("mower-rescue", "other-rescue") }, "acme/nograns"), { door: "distro" }),
      /grants\.steps needs task\/next and task\/submit/,
    );
    assert.equal((await type("mower-rescue"))!.app, "acme/teleop/drive");
    assert.equal(await type("other-rescue"), undefined, "a refused app makes no type");
  });

  /** acme/work answers `human` and takes the kinds of work an app on it
   *  declares (`provides.human.declare`): its `declare` step keeps each
   *  call, per server, and refuses a skill named `taken`. */
  const workStep = (name: string, input: string, body: string) =>
    `import { z, defineStep } from "strut";
const load = (ctx) => ((globalThis.__acmeWork ??= {})[ctx.services.dataDir] ??= { calls: [], made: [] });
export default defineStep({ type: "acme/work/${name}", input: ${input}, output: z.any(), async run(cfg, ctx) {${body}} });
`;
  const WORK: Record<string, string> = {
    "strut.yaml": "package: acme/work\nversion: 1.0.0\nprovides:\n  human:\n    ask: ask\n    settled: settled\n    declare: declare\n",
    "steps/ask.ts": workStep("ask", "z.object({ task: z.string() }).passthrough()", `return { status: "none" };`),
    "steps/settled.ts": workStep("settled", "z.object({ id: z.string() })", `return { settled: false };`),
    "steps/declare.ts": workStep(
      "declare",
      "z.object({ app: z.string(), title: z.string(), tasks: z.record(z.string(), z.record(z.string(), z.unknown())) })",
      `
      const s = load(ctx);
      s.calls.push({ input: cfg, package: ctx.package ?? null, actor: ctx.actor ?? null, app: ctx.app?.name ?? null });
      const names = Object.keys(cfg.tasks);
      if (names.includes("taken")) throw new Error("the skill taken is the app acme/other/page's: give this app's another name");
      const created = names.filter((n) => !s.made.includes(n));
      s.made.push(...created);
      return { created, changed: names.filter((n) => !created.includes(n)) };
    `,
    ),
  };
  const installWork = async () => {
    const dir = join(root, "src", "acme-work");
    for (const [rel, text] of Object.entries(WORK)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    await strut.packages.install(`file:${dir}`, { door: "distro" });
  };
  type Call = { input: { app: string; title: string; tasks: Record<string, Record<string, unknown>> }; package: string | null; actor: string | null; app: string | null };
  const declared = (): Call[] => (globalThis as { __acmeWork?: Record<string, { calls: Call[] }> }).__acmeWork?.[strut.dataDir]?.calls ?? [];
  const listedAs = async (pkg: string) => ((await (await strut.app.request("/packages")).json()) as { packages: InstalledPackage[] }).packages.find((p) => p.package === pkg)!;

  it("hands an app on a package its kinds of work, as written and as strut's own call, beside an app on the task store", async () => {
    await installWork();
    assert.equal((await listedAs("acme/work")).provides?.human?.declare, "acme/work/declare");

    const first = await strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": ON_PACKAGE }), { door: "distro" });
    assert.equal(declared().length, 1);
    assert.deepEqual(declared()[0], { input: { app: "acme/teleop/drive", title: "Mower rescue", tasks: manifest(ON_PACKAGE).tasks }, package: "acme/work", actor: null, app: null });
    assert.ok(first.warnings.some((w) => /^the app acme\/teleop\/drive: tasks: mower-rescue made in acme\/work — an admin turns it on in that package's admin page/.test(w)), first.warnings.join("\n"));
    assert.equal(first.missing.types, undefined, "the package's admin page shows what is off");
    assert.equal(await type("mower-rescue"), undefined, "the task store holds none of it");

    // An update hands it over again, as the app now writes it.
    await strut.packages.install(await release("1.1.0", { "apps/drive/app.yaml": ON_PACKAGE.replace("Drive a stuck mower free.", "Drive it free.") }), { door: "distro" });
    assert.equal(declared().length, 2);
    assert.equal(declared()[1]!.input.tasks["mower-rescue"]!["intro"], "Drive it free.");

    // An app on the task store, installed beside it, declares there as before.
    const old = await strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": DRIVE.replace("mower-rescue", "scan-page") }, "acme/scan"), { door: "distro" });
    assert.deepEqual(old.missing.types, ["scan-page"]);
    assert.equal((await type("scan-page"))?.enabled, false);
    assert.equal(declared().length, 2, "the package hears nothing of it");
  });

  it("refuses the publish the package refuses, and an app whose package takes no kinds of work here", async () => {
    await installWork();
    await assert.rejects(
      strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": ON_PACKAGE.replace("mower-rescue", "taken") }), { door: "distro" }),
      /the app acme\/teleop\/drive — app\.yaml: tasks: the skill taken is the app acme\/other\/page's: give this app's another name/,
    );
    await assert.rejects(
      strut.packages.install(await release("1.0.0", { "apps/drive/app.yaml": ON_PACKAGE.replace("worker: acme/work", "worker: acme/nobody") }, "acme/lost"), { door: "distro" }),
      /tasks: this app's work is acme\/nobody's \(worker:\), which takes no kinds of work an app declares: it does not answer the human step here/,
    );
  });
});
