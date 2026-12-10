import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  createTasks,
  memoryTaskStores,
  openTaskStores,
  tasksPath,
  TaskError,
  type TaskErrorCode,
  type TasksService,
} from "./tasks.js";
import { SCHEMA_VERSION } from "./db.js";
import {
  dirTutorialFiles,
  memoryTutorialFiles,
  TUTORIAL_FILE_MAX_BYTES,
  tutorialFilesRoot,
  type TutorialFiles,
} from "./tutorial-files.js";
import { dirTestFiles, memoryTestFiles, testFilesRoot } from "./test-files.js";
import { MemoryLedgerStore } from "../payments/ledger-memory.js";
import { openLedger, type LedgerStore } from "../payments/ledger.js";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { appIdentity } from "../auth.js";
import { kitForTests } from "../test-util/app-kit.js";
import { keySignIn, publicAppToken, setEnv, stepCall } from "../test-util/public-door.js";
import { visitorWrite } from "../visitors.js";
import { installWorkersPackage, PACKAGE_WORKERS_APP } from "../test-util/workers-package.js";

const T0 = Date.parse("2026-12-10T12:00:00Z");
const MIN = 60_000;
const SCHEMA = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
const IMPLS = ["SQLite", "memory"] as const;

const refused = (code: TaskErrorCode, re?: RegExp) => (e: unknown) =>
  e instanceof TaskError && e.code === code && (!re || re.test(e.message));

// ── 1. tutorial-files storage & path safety ────────────────────────────────

for (const kind of ["disk", "memory"] as const) {
  describe(`tutorial-files storage (${kind})`, () => {
    let dir: string;
    let files: TutorialFiles;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-tut-files-"));
      files = kind === "disk" ? dirTutorialFiles(tutorialFilesRoot(dir)) : memoryTutorialFiles();
    });
    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("stores, reads, checks, and removes files with owner-only permissions on disk", async () => {
      const data = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
      assert.equal(await files.has("scan-cover", "good.jpg"), false);
      assert.equal(await files.read("scan-cover", "good.jpg"), null);

      await files.put("scan-cover", "good.jpg", data);
      await files.put("scan-cover", "examples/bad.png", new Uint8Array([1, 2]));
      await files.put("scan-page", "good.jpg", new Uint8Array([9, 9]));

      assert.equal(await files.has("scan-cover", "good.jpg"), true);
      assert.deepEqual(await files.read("scan-cover", "good.jpg"), data);
      assert.deepEqual(await files.read("scan-cover", "examples/bad.png"), new Uint8Array([1, 2]));

      if (kind === "disk") {
        const skillDir = join(tutorialFilesRoot(dir), "scan-cover");
        const filePath = join(skillDir, "good.jpg");
        assert.equal((await stat(skillDir)).mode & 0o077, 0, "skill directory must be owner-only");
        assert.equal((await stat(filePath)).mode & 0o077, 0, "tutorial file must be owner-only");
      }

      await files.removeAll("scan-cover");
      assert.equal(await files.has("scan-cover", "good.jpg"), false);
      assert.equal(await files.has("scan-cover", "examples/bad.png"), false);
      assert.equal(await files.has("scan-page", "good.jpg"), true, "other skills untouched");
    });

    it("rejects path traversal, invalid slugs, and files over 3.8 MB cap", async () => {
      const tiny = new Uint8Array([1, 2, 3]);
      for (const badSlug of ["", "../evil", "Bad_Slug", "-leading", "trailing-", "a/b"]) {
        await assert.rejects(files.put(badSlug, "a.jpg", tiny), /skill slug/);
        await assert.rejects(files.read(badSlug, "a.jpg"), /skill slug/);
        await assert.rejects(files.removeAll(badSlug), /skill slug/);
      }
      for (const badPath of ["", "/etc/passwd", "../secret.jpg", "a/../b.jpg", "a\\b.jpg", "a\0b.jpg", "."]) {
        await assert.rejects(files.put("scan-cover", badPath, tiny), /not a path/);
        await assert.rejects(files.read("scan-cover", badPath), /not a path/);
      }
      const tooBig = new Uint8Array(TUTORIAL_FILE_MAX_BYTES + 1);
      await assert.rejects(files.put("scan-cover", "huge.jpg", tooBig), /3800000/);
    });
  });
}

// ── 2. Store & service parity: SQLite vs memory ────────────────────────────

for (const impl of IMPLS) {
  describe(`worker skills & tutorials: ${impl}`, () => {
    let dir: string;
    let clock: number;
    let ledger: LedgerStore;
    let svc: TasksService;
    let tutFiles: TutorialFiles;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "strut-skills-"));
      clock = T0;
      ledger = impl === "SQLite" ? await openLedger({ dataDir: dir }) : new MemoryLedgerStore();
      tutFiles = impl === "SQLite" ? dirTutorialFiles(tutorialFilesRoot(dir)) : memoryTutorialFiles();
      const testFiles = impl === "SQLite" ? dirTestFiles(testFilesRoot(dir)) : memoryTestFiles();
      svc = createTasks({
        open: impl === "SQLite" ? () => openTaskStores({ dataDir: dir }) : async () => memoryTaskStores(),
        ...(impl === "SQLite" ? { exists: () => existsSync(tasksPath(dir)) } : {}),
        now: () => clock,
        ledger: async () => ledger,
        ledgerIfAny: async () => ledger,
        testFiles,
        tutorialFiles: tutFiles,
        adminRun: async () => true,
      });
    });

    afterEach(async () => {
      await svc.close();
      await ledger.close();
      await rm(dir, { recursive: true, force: true });
    });

    it("keeps SQLite SCHEMA_VERSION = 2 with additive skills tables", async () => {
      await svc.skills.save("scan-cover", { title: "Scan Cover" }, "admin");
      if (impl === "SQLite") {
        const db = new DatabaseSync(tasksPath(dir));
        try {
          const ver = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
          assert.equal(ver, SCHEMA_VERSION);
          assert.equal(ver, 2);
          const tables = (db.prepare("select name from sqlite_master where type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
          assert.ok(tables.includes("skills"));
          assert.ok(tables.includes("task_type_skills"));
          assert.ok(tables.includes("worker_skill_progress"));
        } finally {
          db.close();
        }
      }
    });

    it("orders linked skills by sort_order (0, 1, 2…), omits disabled skills, and reuses completion across task types", async () => {
      await svc.capability.setType("book-scan", { app: "book-scanner", answer: SCHEMA, open: true }, "admin");
      await svc.capability.setType("dissertation", { app: "book-scanner", answer: SCHEMA, open: true }, "admin");

      await svc.skills.save(
        "scan-cover",
        {
          title: { en: "Scan Cover", es: "Escanear portada" },
          description: { en: "Take a crisp cover photo", es: "Toma una foto nítida" },
          tutorial: { cards: [{ id: "c1", title: "Hold flat", image: "cover-good.jpg", badImage: "cover-bad.jpg" }] },
        },
        "admin",
      );
      await svc.skills.save("scan-page", { title: "Scan Page", tutorial: { cards: [{ id: "p1", caption: "Both pages" }] } }, "admin");
      await svc.skills.save("scan-toc", { title: "Scan TOC", tutorial: { cards: [{ id: "t1", caption: "TOC" }] } }, "admin");
      await svc.skills.save("scan-back-cover", { title: "Back Cover", enabled: false, tutorial: { cards: [{ id: "b1" }] } }, "admin");

      // Non-alphabetical order to verify sort_order is respected: scan-toc (0), scan-cover (1), scan-page (2), scan-back-cover (3, disabled)
      await svc.skills.setTaskSkills("book-scan", ["scan-toc", "scan-cover", "scan-page", "scan-back-cover"], "admin");
      // Dissertation reuses scan-cover and scan-page in different order
      await svc.skills.setTaskSkills("dissertation", ["scan-page", "scan-cover"], "admin");

      const beforeBook = await svc.worker.tutorials!("ann", { type: "book-scan", app: "book-scanner" });
      assert.deepEqual(
        beforeBook.skills.map((s) => s.slug),
        ["scan-toc", "scan-cover", "scan-page"],
        "ordered by sort_order with disabled skills excluded",
      );
      assert.equal(beforeBook.pendingCount, 3);
      assert.equal(beforeBook.skills[1].completed, false);
      assert.equal(beforeBook.skills[1].completedAt, undefined);
      assert.equal(beforeBook.skills[1].stale, undefined);

      // task/me includes additive tutorials summary
      const me0 = await svc.worker.me("ann", { app: "book-scanner" });
      const bookMe0 = me0.types.find((t) => t.name === "book-scan");
      const dissMe0 = me0.types.find((t) => t.name === "dissertation");
      assert.deepEqual(bookMe0?.tutorials, { total: 3, done: 0, pending: 3 });
      assert.deepEqual(dissMe0?.tutorials, { total: 2, done: 0, pending: 2 });

      // Worker completes scan-cover and scan-page while working on book-scan
      clock += MIN;
      const c1 = await svc.worker.completeSkill!("ann", { skill: "scan-cover", tutorialVersion: 1, via: "viewed", app: "book-scanner" });
      assert.deepEqual(c1, { ok: true, skill: "scan-cover", tutorialVersion: 1, completedAt: clock });
      await svc.worker.completeSkill!("ann", { skill: "scan-page", tutorialVersion: 1, via: "practice", app: "book-scanner" });

      // Cross-task reuse: dissertation now has 0 pending!
      const dissAfter = await svc.worker.tutorials!("ann", { type: "dissertation", app: "book-scanner" });
      assert.deepEqual(
        dissAfter.skills.map((s) => s.slug),
        ["scan-page", "scan-cover"],
      );
      assert.equal(dissAfter.pendingCount, 0);
      assert.equal(dissAfter.skills[0].completed, true);
      assert.equal(dissAfter.skills[1].completed, true);

      const me1 = await svc.worker.me("ann", { app: "book-scanner" });
      assert.deepEqual(me1.types.find((t) => t.name === "book-scan")?.tutorials, { total: 3, done: 2, pending: 1 });
      assert.deepEqual(me1.types.find((t) => t.name === "dissertation")?.tutorials, { total: 2, done: 2, pending: 0 });

      // Staff listing shows linked task types and completion counts
      const staffList = await svc.skills.list();
      const cover = staffList.find((s) => s.slug === "scan-cover")!;
      assert.deepEqual(cover.taskTypes, ["book-scan", "dissertation"]);
      assert.equal(cover.completedCount, 1);

      // Re-ordering replaces the list cleanly
      await svc.skills.setTaskSkills("book-scan", ["scan-cover"], "admin");
      const reordered = await svc.worker.tutorials!("ann", { type: "book-scan", app: "book-scanner" });
      assert.deepEqual(
        reordered.skills.map((s) => s.slug),
        ["scan-cover"],
      );
      assert.equal(reordered.pendingCount, 0);

      // A task type with no linked skills omits `tutorials` from task/me
      await svc.capability.setType("plain-type", { app: "book-scanner", answer: SCHEMA, open: true }, "admin");
      const me2 = await svc.worker.me("ann", { app: "book-scanner" });
      assert.equal(me2.types.find((t) => t.name === "plain-type")?.tutorials, undefined);
    });

    it("tracks tutorial_version vs required_version (requireReview) and stale status", async () => {
      await svc.capability.setType("book-scan", { app: "book-scanner", answer: SCHEMA, open: true }, "admin");
      const created = await svc.skills.save(
        "scan-cover",
        { title: "Scan Cover", tutorial: { cards: [{ id: "c1", caption: "v1" }] } },
        "admin",
      );
      assert.equal(created.tutorialVersion, 1);
      assert.equal(created.requiredVersion, 0);
      await svc.skills.setTaskSkills("book-scan", ["scan-cover"], "admin");

      // Metadata-only edit leaves versions unchanged
      const metaOnly = await svc.skills.save("scan-cover", { title: "Scan Book Cover" }, "admin");
      assert.equal(metaOnly.tutorialVersion, 1);
      assert.equal(metaOnly.requiredVersion, 0);

      // Worker completes v1
      await svc.worker.completeSkill!("ann", { skill: "scan-cover", tutorialVersion: 1, app: "book-scanner" });
      let tut = await svc.worker.tutorials!("ann", { type: "book-scan", app: "book-scanner" });
      assert.equal(tut.skills[0].completed, true);
      assert.equal(tut.skills[0].stale, undefined);
      assert.equal(tut.pendingCount, 0);

      // Minor tutorial edit (requireReview omitted/false): tutorialVersion -> 2, requiredVersion stays 0
      const v2 = await svc.skills.save(
        "scan-cover",
        { tutorial: { cards: [{ id: "c1", caption: "v2 typo fix" }] } },
        "admin",
      );
      assert.equal(v2.tutorialVersion, 2);
      assert.equal(v2.requiredVersion, 0);

      tut = await svc.worker.tutorials!("ann", { type: "book-scan", app: "book-scanner" });
      assert.equal(tut.skills[0].completed, true, "still completed when required_version did not increase");
      assert.equal(tut.skills[0].stale, true, "marked stale because completed on v1 < v2");
      assert.equal(tut.pendingCount, 0);

      // Major tutorial edit with requireReview: true -> tutorialVersion -> 3, requiredVersion -> 3
      const v3 = await svc.skills.save(
        "scan-cover",
        { tutorial: { cards: [{ id: "c1", caption: "v3 new rule" }] }, requireReview: true },
        "admin",
      );
      assert.equal(v3.tutorialVersion, 3);
      assert.equal(v3.requiredVersion, 3);

      tut = await svc.worker.tutorials!("ann", { type: "book-scan", app: "book-scanner" });
      assert.equal(tut.skills[0].completed, false, "must re-review after requireReview bump");
      assert.equal(tut.skills[0].stale, undefined);
      assert.equal(tut.pendingCount, 1);

      // Completing a future version is refused
      await assert.rejects(
        svc.worker.completeSkill!("ann", { skill: "scan-cover", tutorialVersion: 4, app: "book-scanner" }),
        refused("bad_request"),
      );

      // Worker completes v3 -> completed again, not stale
      await svc.worker.completeSkill!("ann", { skill: "scan-cover", tutorialVersion: 3, app: "book-scanner" });
      tut = await svc.worker.tutorials!("ann", { type: "book-scan", app: "book-scanner" });
      assert.equal(tut.skills[0].completed, true);
      assert.equal(tut.skills[0].stale, undefined);
      assert.equal(tut.pendingCount, 0);

      // Monotonic: re-submitting v1 does not downgrade progress from v3
      const mono = await svc.worker.completeSkill!("ann", { skill: "scan-cover", tutorialVersion: 1, app: "book-scanner" });
      assert.equal(mono.tutorialVersion, 3);
    });

    it("enforces owner scoping and validates card testId against active practice tests", async () => {
      await svc.owners.open("acme", "admin");
      await svc.owners.open("beta", "admin");
      await svc.capability.setType("house-type", { app: "workers", answer: SCHEMA, open: true }, "admin");
      await svc.capability.setType("acme/type", { app: "workers", answer: SCHEMA, open: true, owner: "acme" }, "admin");
      await svc.capability.setType("beta/type", { app: "workers", answer: SCHEMA, open: true, owner: "beta" }, "admin");

      await svc.skills.save("shared-skill", { title: "Shared" }, "admin");
      await svc.skills.save("acme-skill", { title: "Acme Only", owner: "acme" }, "admin");

      // House/shared skill can link to both house and customer task types
      await svc.skills.setTaskSkills("house-type", ["shared-skill"], "admin");
      await svc.skills.setTaskSkills("acme/type", ["shared-skill", "acme-skill"], "admin");

      // Customer-owned skill refused on house type and another customer's type
      await assert.rejects(svc.skills.setTaskSkills("house-type", ["acme-skill"], "admin"), refused("bad_request"));
      await assert.rejects(svc.skills.setTaskSkills("beta/type", ["acme-skill"], "admin"), refused("bad_request"));

      // Changing a skill's owner when linked to an incompatible type is refused
      await assert.rejects(svc.skills.save("shared-skill", { owner: "acme" }, "admin"), refused("bad_request"));

      // Filter list by owner
      const acmeSkills = await svc.skills.list({ owner: "acme" });
      assert.deepEqual(
        acmeSkills.map((s) => s.slug),
        ["acme-skill"],
      );

      // Practice test reference validation
      const checkTest = await svc.tests.create({ type: "house-type", kind: "check", show: {}, expected: { ok: true } }, "admin");
      const practiceTest = await svc.tests.create({ type: "house-type", kind: "practice", show: {}, expected: { ok: true } }, "admin");
      await assert.rejects(
        svc.skills.save("bad-ref", { title: "Bad", tutorial: { cards: [{ id: "c1", testId: checkTest.id }] } }, "admin"),
        refused("bad_request", /practice/),
      );
      await assert.rejects(
        svc.skills.save("bad-ref2", { title: "Bad", tutorial: { cards: [{ id: "c1", testId: "nonexistent" }] } }, "admin"),
        refused("bad_request", /practice/),
      );
      const okRef = await svc.skills.save("good-ref", { title: "Good", tutorial: { cards: [{ id: "c1", testId: practiceTest.id }] } }, "admin");
      assert.equal(okRef.tutorial?.cards[0].testId, practiceTest.id);
    });

    it("atomically deletes skill, its links, worker progress, and tutorial files", async () => {
      await svc.capability.setType("book-scan", { app: "book-scanner", answer: SCHEMA, open: true }, "admin");
      await svc.skills.save("scan-cover", { title: "Cover", tutorial: { cards: [{ id: "c1", image: "cover.jpg" }] } }, "admin");
      await svc.skills.putFile("scan-cover", "cover.jpg", new Uint8Array([0xff, 0xd8, 0xff]));
      await svc.skills.setTaskSkills("book-scan", ["scan-cover"], "admin");
      await svc.worker.completeSkill!("ann", { skill: "scan-cover", tutorialVersion: 1, app: "book-scanner" });

      // Worker & staff can read the tutorial file
      const workerFile = await svc.worker.tutorialFile!("ann", { skill: "scan-cover", path: "cover.jpg", app: "book-scanner" });
      assert.equal(workerFile.mediaType, "image/jpeg");
      assert.equal(workerFile.data, Buffer.from([0xff, 0xd8, 0xff]).toString("base64"));

      const del = await svc.skills.delete("scan-cover");
      assert.deepEqual(del, { ok: true, slug: "scan-cover" });

      assert.deepEqual(await svc.skills.list(), []);
      const tut = await svc.worker.tutorials!("ann", { type: "book-scan", app: "book-scanner" });
      assert.deepEqual(tut.skills, []);
      assert.equal(await tutFiles.has("scan-cover", "cover.jpg"), false);
      await assert.rejects(svc.skills.delete("scan-cover"), refused("unknown_skill"));
    });
  });
}

// ── 3. HTTP routes, staff/* steps, and signed-in visitor worker steps ───────

describe("skills HTTP routes, staff/* steps, and worker step permissions", () => {
  const KEY = "skills-admin-key";
  const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
  let dir: string;
  let restore: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let workerAppToken: string;
  let adminAppToken: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-skills-http-"));
    restore = setEnv({ STRUT_API_KEY: KEY, STRUT_PUBLIC_VIEW: "1" });
    const kit = await kitForTests();
    const workspace = new WorkspaceManager(join(dir, "ws"));
    strut = await createStrut({ dataDir: dir, workspace, kit, scheduler: false, serveUi: false, autoResume: false });

    // Publish a worker app granting the task/* skill steps
    const appDir = join(dir, "worker-app");
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(appDir, "src"), { recursive: true });
    await writeFile(
      join(appDir, "app.yaml"),
      `title: Book Scanner\ngrants:\n  steps: [task/next, task/submit, task/me, task/tutorials, task/tutorial-file, task/complete-skill]\n`,
    );
    await writeFile(join(appDir, "src", "App.tsx"), `export default function App() { return <div>ok</div>; }\n`);
    const pub = await strut.apps.publish(appDir, "book-scanner", { source: "api" });
    assert.ok("version" in pub && pub.version, `publish worker app: ${JSON.stringify(pub)}`);

    const req = (path: string, init?: RequestInit) => strut.app.request(path, init);
    // Put worker app in public view with browser key sign-in
    const putView = await req("/public-view", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        apps: [{ name: "book-scanner" }],
        visitors: { signIn: ["key"] },
      }),
    });
    assert.equal(putView.status, 200, await putView.clone().text());
    workerAppToken = await publicAppToken(req, "book-scanner");

    // Install Workers admin package so staff/* steps can run through its admin app
    await installWorkersPackage(req, { authorization: `Bearer ${KEY}` });
    const workersApp = await strut.apps.get(PACKAGE_WORKERS_APP);
    assert.ok(workersApp, "Workers app installed");
    adminAppToken = appIdentity(workersApp.name, workersApp.version);
  });

  afterEach(async () => {
    await strut.close();
    restore();
    await rm(dir, { recursive: true, force: true });
  });

  it("enforces admin-only HTTP routes and staff/* steps, and allows signed-in visitor worker steps", async () => {
    const req = (path: string, init?: RequestInit) => strut.app.request(path, init);
    // Task type creation (admin)
    const mkType = await req("/tasks/types/book-scan", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ app: "book-scanner", answer: SCHEMA, open: true }),
    });
    assert.equal(mkType.status, 200);

    // Anonymous HTTP request to /tasks/skills is refused (401)
    const anonGet = await req("/tasks/skills");
    assert.equal(anonGet.status, 401);

    // Create skill via HTTP PUT /tasks/skills/:slug
    const putSkill = await req("/tasks/skills/scan-cover", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({
        title: { en: "Scan Cover" },
        description: "Capture the full cover",
        tutorial: { cards: [{ id: "c1", title: "Good cover", image: "cover.jpg" }] },
      }),
    });
    assert.equal(putSkill.status, 200);
    const saved = (await putSkill.json()) as { skill: { slug: string; tutorialVersion: number; requiredVersion: number } };
    assert.equal(saved.skill.slug, "scan-cover");
    assert.equal(saved.skill.tutorialVersion, 1);
    assert.equal(saved.skill.requiredVersion, 0);

    // Upload & read tutorial image via HTTP PUT/GET /tasks/skills/:slug/files/:path
    const imgBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const putFile = await req("/tasks/skills/scan-cover/files/cover.jpg", {
      method: "PUT",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/octet-stream" },
      body: imgBytes,
    });
    assert.equal(putFile.status, 200);
    const getFile = await req("/tasks/skills/scan-cover/files/cover.jpg", {
      headers: { authorization: `Bearer ${KEY}` },
    });
    assert.equal(getFile.status, 200);
    const fileJson = (await getFile.json()) as { mediaType: string; data: string };
    assert.equal(fileJson.mediaType, "image/jpeg");
    assert.equal(fileJson.data, Buffer.from(imgBytes).toString("base64"));

    // Link skill to task type via HTTP PUT /tasks/types/:name/skills
    const linkRes = await req("/tasks/types/book-scan/skills", {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ skills: ["scan-cover"] }),
    });
    assert.equal(linkRes.status, 200);

    // Staff steps via admin app door: staff/skills, staff/save-skill, staff/tutorial-file (upload & read), staff/save-task-skills
    const staffSave = await stepCall(
      req,
      "/mcp",
      "staff/save-skill",
      {
        slug: "scan-page",
        title: { en: "Scan Page" },
        tutorial: { cards: [{ id: "p1", caption: "Flatten the spine", image: "page.png" }] },
      },
      { authorization: `Bearer ${KEY}` },
      adminAppToken,
    );
    assert.equal(staffSave.error, undefined);
    assert.equal((staffSave.result as any).skill.tutorialVersion, 1);

    const staffUploadImg = await stepCall(
      req,
      "/mcp",
      "staff/tutorial-file",
      { skill: "scan-page", path: "page.png", base64: Buffer.from(imgBytes).toString("base64") },
      { authorization: `Bearer ${KEY}` },
      adminAppToken,
    );
    assert.equal(staffUploadImg.error, undefined);
    assert.equal((staffUploadImg.result as any).ok, true);
    assert.equal((staffUploadImg.result as any).mediaType, "image/png");

    const staffLink = await stepCall(
      req,
      "/mcp",
      "staff/save-task-skills",
      { type: "book-scan", skills: ["scan-cover", "scan-page"] },
      { authorization: `Bearer ${KEY}` },
      adminAppToken,
    );
    assert.equal(staffLink.error, undefined);
    assert.deepEqual((staffLink.result as any).skills, ["scan-cover", "scan-page"]);

    const staffList = await stepCall(req, "/mcp", "staff/skills", {}, { authorization: `Bearer ${KEY}` }, adminAppToken);
    assert.equal(staffList.error, undefined);
    assert.equal(((staffList.result as any).skills as any[]).length, 2);

    const staffReadImg = await stepCall(req, "/mcp", "staff/tutorial-file", { skill: "scan-cover", path: "cover.jpg" }, { authorization: `Bearer ${KEY}` }, adminAppToken);
    assert.equal(staffReadImg.error, undefined);
    assert.equal((staffReadImg.result as any).data, Buffer.from(imgBytes).toString("base64"));

    // Anonymous visitor is refused on task/tutorials and task/complete-skill
    const anonTut = await stepCall(req, "/public/mcp", "task/tutorials", { type: "book-scan" }, {}, workerAppToken);
    assert.ok(anonTut.error, "anonymous visitor cannot call task/tutorials");

    // Signed-in visitor calls task/me, task/tutorials, task/tutorial-file, task/complete-skill
    const visitor = await keySignIn(req);
    const vHeaders = { authorization: `Bearer ${visitor.token}` };

    // task/complete-skill is not counted as visitorWrite (uses worker rate limit like task/submit)
    assert.equal(visitorWrite("task/complete-skill", { skill: "scan-cover", tutorialVersion: 1 }), false);

    const meBefore = await stepCall(req, "/public/mcp", "task/me", {}, vHeaders, workerAppToken);
    assert.equal(meBefore.error, undefined);
    assert.deepEqual((meBefore.result as any).types[0].tutorials, { total: 2, done: 0, pending: 2 });

    const tuts = await stepCall(req, "/public/mcp", "task/tutorials", { type: "book-scan" }, vHeaders, workerAppToken);
    assert.equal(tuts.error, undefined);
    assert.equal((tuts.result as any).pendingCount, 2);
    assert.deepEqual(((tuts.result as any).skills as any[]).map((s) => s.slug), ["scan-cover", "scan-page"]);

    const img = await stepCall(req, "/public/mcp", "task/tutorial-file", { skill: "scan-cover", path: "cover.jpg" }, vHeaders, workerAppToken);
    assert.equal(img.error, undefined);
    assert.equal((img.result as any).mediaType, "image/jpeg");
    assert.equal((img.result as any).data, Buffer.from(imgBytes).toString("base64"));

    const done = await stepCall(req, "/public/mcp", "task/complete-skill", { skill: "scan-cover", tutorialVersion: 1, via: "viewed" }, vHeaders, workerAppToken);
    assert.equal(done.error, undefined);
    assert.equal((done.result as any).ok, true);
    assert.equal((done.result as any).tutorialVersion, 1);

    const meAfter = await stepCall(req, "/public/mcp", "task/me", {}, vHeaders, workerAppToken);
    assert.equal(meAfter.error, undefined);
    assert.deepEqual((meAfter.result as any).types[0].tutorials, { total: 2, done: 1, pending: 1 });

    // Visitor cannot call staff/* steps
    const visitorStaff = await stepCall(req, "/public/mcp", "staff/skills", {}, vHeaders, workerAppToken);
    assert.ok(visitorStaff.error, "visitor must not call staff/skills");

    // Delete skill via staff/delete-skill
    const del = await stepCall(req, "/mcp", "staff/delete-skill", { slug: "scan-cover" }, { authorization: `Bearer ${KEY}` }, adminAppToken);
    assert.equal(del.error, undefined);
    assert.deepEqual(del.result, { ok: true, slug: "scan-cover" });

    const afterDel = await req("/tasks/skills", { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(afterDel.status, 200);
    assert.deepEqual(((await afterDel.json()) as any).skills.map((s: any) => s.slug), ["scan-page"]);
  });
});
