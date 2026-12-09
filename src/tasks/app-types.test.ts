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
import { appTaskTypeProblems, appTypesMissing } from "./app-types.js";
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
});
