/**
 * `strut/tasks` (src/apps/tasks-seed.ts, plans/human-steps.md §5): the
 * worker app every server has, strut/views' WorkerPage. It is seeded at boot
 * and built; an admin puts it in the public view; a task type names it as
 * its app — here a STANDING type that takes a photo (§5.7), the open-ended
 * "snap a picture" task — and a worker signed in with their Sphinx account
 * picks a task up, answers it with the photo on `POST /public/mcp` as the
 * page does, and the workflow runs on the answer — and replies (`task/reply`):
 * the worker reads the reply on their history and opens its picture, and
 * staff read it on the task.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import type { RunSummary } from "../core.js";
import { hostConfigFromEnv } from "../server.js";
import { kitForTests } from "../test-util/app-kit.js";
import { jpeg, publicAppToken, setEnv, sphinxSignIn, stepCall } from "../test-util/public-door.js";
import { treeHash } from "../version.js";
import { TASKS_APP, TASKS_DIR, seedTasksApp } from "./tasks-seed.js";
import { installWorkersPackage } from "../test-util/workers-package.js";

const KEY = "worker-app-key";
const admin = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, autoResume: false, wakeDelayMs: 0 } as const;
const seedsOff = { jamie: false, knowledge: false, earnings: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false } as const;

/** The open-ended task: a photo of a nutrition label, checked only for being there. */
const LABELS = `name: label-photos
params:
  ask: "Photograph a nutrition label: the whole panel, flat, in good light."
steps:
  - id: photo
    type: human
    config:
      task: label-photo
      show:
        ask: "{{ params.ask }}"
  - id: tell
    type: task/reply
    config:
      task: "{{ photo.task }}"
      show:
        ask: "Thanks! Here is your label."
        product: "{{ photo.answer.product }}"
      files: "{{ photo.attachments }}"
  - id: done
    type: pack
    config:
      by: "{{ photo.by }}"
      photos: "{{ photo.attachments.length }}"
      product: "{{ photo.answer.product }}"
`;

/** A page photo the run judges: "blurry" is refused with why, anything else OK'd; it pays on ok. */
const PAGES = `name: page-photos
steps:
  - id: photo
    type: human
    config:
      task: page-photo
      show:
        ask: "Photograph the next page."
  - id: tell
    type: task/reply
    config:
      task: "{{ photo.task }}"
      show:
        ask: "{{ photo.answer.page === 'blurry' ? 'RETAKE' : 'OK' }}"
      verdict: "{{ photo.answer.page === 'blurry' ? 'rejected' : 'ok' }}"
      why: "{{ photo.answer.page === 'blurry' ? 'Too blurry: take it again' : '' }}"
`;

describe("strut/tasks: the worker app every server has", () => {
  let root: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://labels.test${path}`, init);
  const staff = async (method: string, path: string, body?: unknown, status = 200) => {
    const res = await req(path, { method, headers: admin, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    assert.equal(res.status, status, `${method} ${path}: ${text}`);
    return JSON.parse(text) as Record<string, any>;
  };

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY, STRUT_PEER_KEY: undefined });
    root = await mkdtemp(join(tmpdir(), "strut-worker-app-"));
    strut = await createStrut({ ...quiet, ...seedsOff, workspace: new WorkspaceManager(join(root, "ws")), kit: await kitForTests() });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    restoreEnv?.();
    await rm(root, { recursive: true, force: true });
  });

  it("is seeded at boot and built, first-party but not an admin's; a reboot is a no-op; `tasksApp: false` and STRUT_HOST_CONFIG turn it off", async () => {
    const app = await strut.apps.get(TASKS_APP);
    assert.ok(app, "seeded");
    assert.deepEqual([app.version, app.publisher, app.versions[app.version]?.source, app.stale, app.manifest.admin, app.manifest.title], ["v1", "strut", "seed", false, undefined, "Tasks"]);
    assert.deepEqual(app.manifest.permissions, ["camera"]);
    assert.equal(app.hash, await treeHash(TASKS_DIR));
    const info = JSON.parse(await readFile(join(app.dir, "dist", "build.json"), "utf8"));
    assert.deepEqual(info.warnings, []);
    assert.deepEqual(await seedTasksApp({ workspace: strut.workspace, kit: await kitForTests() }), { version: "v1", changed: false });
    const off = await createStrut({ ...quiet, ...seedsOff, views: false, workspace: new WorkspaceManager(join(root, "off")), kit: await kitForTests(), tasksApp: false });
    assert.equal(await off.apps.get(TASKS_APP), null);
    await off.close?.();
    const file = join(root, "host.json");
    await writeFile(file, JSON.stringify({ tasksApp: false }));
    assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), { tasksApp: false });
    await writeFile(file, JSON.stringify({ tasksApp: true }));
    assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"tasksApp" must be false/);
  });

  it("an open-ended photo task: a standing type drawn by strut/tasks in the public view, a worker's pick-up answered with a photo, the workflow run on the answer and its reply read by the worker and staff", async () => {
    // ── The workflow and its type: standing, a photo with each answer, paid, open with no tests (ruling 12).
    await staff("POST", "/workflows", { name: "label-photos", yaml: LABELS }, 201);
    const type = await staff("PUT", "/tasks/types/label-photo", {
      app: TASKS_APP,
      answer: { type: "object", properties: { product: { type: "string", title: "Product", maxLength: 120 } } },
      attachments: { max: 2, min: 1, types: ["image/*"] },
      paySats: 50,
      standing: { workflow: "label-photos" },
    });
    assert.deepEqual([type["type"].open, type["type"].standing], [true, { workflow: "label-photos" }]);
    // The queue finds nothing wrong with the app it names.
    const stats = await staff("GET", "/tasks/stats?type=label-photo");
    assert.equal(stats["types"][0].appProblem, undefined, JSON.stringify(stats["types"][0]));

    // ── An admin puts Tasks online from the Workers app (POST /tasks/online), as the
    // Public view tab saves it with nothing unticked; a worker signs in with Sphinx.
    assert.deepEqual(await staff("POST", "/tasks/online", {}), { app: TASKS_APP, public: true });
    const surface = (await staff("GET", "/public-view"))["surface"] as { apps: Array<{ name: string }>; steps: string[] };
    assert.deepEqual(surface.apps.map((a) => a.name), [TASKS_APP]);
    // The employer's name (the brand's): in the page as it is served, which Tasks heads itself with.
    await staff("PUT", "/brand", { name: "Labels & Co" });
    const doc = await (await req(`/public/apps/${TASKS_APP}/document`)).text();
    assert.ok(doc.includes('<meta name="strut-name" content="Labels &amp; Co">'), "the name rides in the document");
    await staff("PUT", "/brand", {});
    const page = await publicAppToken(req, TASKS_APP);
    const worker = await sphinxSignIn(req);
    const call = (t: string, config: Record<string, unknown> = {}) => stepCall(req, "/public/mcp", t, config, { authorization: `Bearer ${worker.token}` }, page);

    // ── The page's first ask picks a task up: no run yet.
    const me = (await call("task/me")).result as { status: string; types: Array<{ name: string; payMsat: number }> };
    assert.deepEqual(me.types.map((t) => [t.name, t.payMsat]), [["label-photo", 50_000]]);
    const next = await call("task/next", { wait: 1 });
    const task = next.result as { lease: string; type: string; show: { ask: string }; payMsat: number; attachments: unknown };
    assert.ok(task?.lease, next.error);
    assert.deepEqual([task.type, task.show.ask, task.payMsat, task.attachments], ["label-photo", "Photograph a nutrition label: the whole panel, flat, in good light.", 50_000, { max: 2, min: 1, types: ["image/*"] }]);
    assert.deepEqual(await strut.store.listRuns("label-photos"), [], "nothing runs until they answer");

    // ── No photo: refused, the task still theirs. With one: sent, and the workflow runs on it.
    assert.match(String((await call("task/submit", { lease: task.lease, answer: { product: "oat milk" } })).error), /bad_answer: task type label-photo needs a file with each answer/);
    const photo = jpeg(2048);
    const sent = await call("task/submit", { lease: task.lease, answer: { product: "oat milk" }, attachments: [{ name: "label.jpg", mediaType: "image/jpeg", data: photo.toString("base64") }] });
    assert.deepEqual(sent, { result: { ok: true } });
    const deadline = Date.now() + 10_000;
    let runs: string[] = [];
    while (!runs.length && Date.now() < deadline) {
      await sleep(10);
      runs = await strut.store.listRuns("label-photos");
    }
    assert.equal(runs.length, 1, "the answer started a run");
    let done: RunSummary | null = null;
    while (done?.status !== "success" && Date.now() < deadline) {
      await sleep(10);
      done = await strut.store.getRunSummary("label-photos", runs[0]!);
    }
    assert.equal(done?.status, "success", JSON.stringify(done));
    assert.deepEqual(done!.output, { by: worker.actor, photos: 1, product: "oat milk" });

    // ── The run's reply: on the worker's history, its picture opened through the lease they answered by; on the task for staff.
    const [answered] = await strut.tasks.capability.list({ runId: runs[0]! });
    const saved = { name: "label.jpg", mediaType: "image/jpeg", size: photo.length, path: `tasks/${answered!.id}/label.jpg` };
    const history = (await call("task/history", { all: true })).result as { items: Array<{ lease: string; reply?: { show: unknown; files: unknown; at: number } }> };
    const reply = history.items.find((i) => i.lease === task.lease)?.reply;
    assert.deepEqual(reply && { show: reply.show, files: reply.files }, { show: { ask: "Thanks! Here is your label.", product: "oat milk" }, files: [saved] });
    const opened = await call("task/file", { lease: task.lease, path: saved.path });
    assert.equal((opened.result as { base64?: string } | undefined)?.base64, photo.toString("base64"), opened.error);
    const view = await staff("GET", `/tasks/${answered!.id}`);
    assert.deepEqual(view["task"].reply, reply);
    const read = await staff("GET", `/tasks/${answered!.id}/files/${saved.path.split("/").map(encodeURIComponent).join("/")}`);
    assert.equal(read["base64"], photo.toString("base64"));

    // ── What it earned is withdrawable at once (no hold by default); the next ask is another pick-up.
    const after = (await call("task/me")).result as { balance: { heldMsat: number; withdrawableMsat: number } };
    assert.deepEqual([after.balance.heldMsat, after.balance.withdrawableMsat], [0, 50_000]);
    const again = (await call("task/next", { wait: 1 })).result as { lease: string };
    assert.ok(again.lease && again.lease !== task.lease);
  });

  it("a type that pays on ok: the run's verdict on task/reply pays the page it OKs, and never the one it refuses", async () => {
    await staff("POST", "/workflows", { name: "page-photos", yaml: PAGES }, 201);
    await staff("PUT", "/tasks/types/page-photo", {
      app: TASKS_APP,
      answer: { type: "object", properties: { page: { type: "string" } } },
      attachments: { max: 1, min: 1, types: ["image/*"] },
      paySats: 4,
      payOn: "ok",
      standing: { workflow: "page-photos" },
    });
    await staff("POST", "/tasks/online", {});
    const page = await publicAppToken(req, TASKS_APP);
    const worker = await sphinxSignIn(req);
    const call = (t: string, config: Record<string, unknown> = {}) => stepCall(req, "/public/mcp", t, config, { authorization: `Bearer ${worker.token}` }, page);
    const shot = { name: "page.jpg", mediaType: "image/jpeg", data: jpeg(1024).toString("base64") };
    /** Takes a page, sends it, and waits for the run its answer started to end. */
    const send = async (pageText: string) => {
      const task = (await call("task/next", { type: "page-photo", wait: 1 })).result as { lease: string; payMsat: number; payOn?: string };
      assert.deepEqual([task.payMsat, task.payOn], [4000, "ok"], "the page says it pays on ok");
      const before = (await strut.store.listRuns("page-photos")).length;
      assert.deepEqual(await call("task/submit", { lease: task.lease, answer: { page: pageText }, attachments: [shot] }), { result: { ok: true } });
      const deadline = Date.now() + 10_000;
      let runs: string[] = [];
      while (runs.length <= before && Date.now() < deadline) {
        await sleep(10);
        runs = await strut.store.listRuns("page-photos");
      }
      let done: RunSummary | null = null;
      while (done?.status !== "success" && Date.now() < deadline) {
        await sleep(10);
        done = await strut.store.getRunSummary("page-photos", runs[0]!);
      }
      assert.equal(done?.status, "success", JSON.stringify(done));
      return task.lease;
    };
    const blurry = await send("blurry");
    const retake = await send("page 7");
    const me = (await call("task/me")).result as { balance: { withdrawableMsat: number }; pendingMsat?: number };
    assert.deepEqual([me.balance.withdrawableMsat, me.pendingMsat], [4000, undefined], "one page paid, nothing waiting");
    const items = ((await call("task/history", { all: true })).result as { items: Array<{ lease: string; earned?: { msat: number }; pending?: unknown; review?: { verdict: string; why?: string } }> }).items;
    const row = (lease: string) => items.find((i) => i.lease === lease)!;
    assert.deepEqual([row(blurry).earned, row(blurry).pending, row(blurry).review?.verdict, row(blurry).review?.why], [undefined, undefined, "rejected", "Too blurry: take it again"]);
    assert.deepEqual([row(retake).earned?.msat, row(retake).review?.verdict], [4000, "ok"]);
    const [refused] = await strut.tasks.capability.list({ type: "page-photo", review: "rejected" });
    assert.equal(refused!.leases[0]!.review?.by, "workflow:page-photos", "staff see whose verdict it was");
  });

  it("task/me enriches dedicated app types with description, icon, and thumbnail without leaking strut/tasks's own description", async () => {
    const appDir = await mkdtemp(join(tmpdir(), "strut-dedicated-worker-app-"));
    try {
      await writeFile(join(appDir, "thumb.jpg"), jpeg(512));
      await writeFile(join(appDir, "src.tsx"), "export default function App() { return null; }\n");
      await writeFile(
        join(appDir, "app.yaml"),
        [
          "title: Book Scanner",
          "description: Scan books page by page on your phone.",
          "icon: book-open",
          "thumbnail: thumb.jpg",
          "entry: src.tsx",
          "grants:",
          "  steps: [task/me, task/next, task/submit]",
        ].join("\n") + "\n",
      );
      const published = await strut.apps.publish(appDir, "book-scanner", { source: "api", surface: "person" });
      assert.equal(published.ok, true, JSON.stringify(published));

      await staff("PUT", "/tasks/types/book-scan", {
        app: "book-scanner",
        title: { en: "Scan book", de: "Buch scannen" },
        answer: { type: "object", properties: {} },
        open: true,
      });
      await staff("PUT", "/public-view", { apps: [{ name: TASKS_APP }, { name: "book-scanner" }] });

      const page = await publicAppToken(req, TASKS_APP);
      const worker = await sphinxSignIn(req, "33".repeat(32));
      const call = (step: string, config: Record<string, unknown> = {}) =>
        stepCall(req, "/public/mcp", step, config, { authorization: `Bearer ${worker.token}` }, page);

      const me = (await call("task/me", { all: true })).result as {
        types: Array<{ name: string; description?: string; icon?: string; thumbnail?: string }>;
      };
      const book = me.types.find((t) => t.name === "book-scan");
      assert.ok(book, "dedicated app type appears on task/me { all: true }");
      assert.equal(book!.description, "Scan books page by page on your phone.");
      assert.equal(book!.icon, "book-open");
      assert.ok(book!.thumbnail?.startsWith("data:image/jpeg;base64,"), "thumbnail encoded as data URL");

      const own = me.types.find((t) => t.name === "label-photo");
      assert.ok(own, "strut/tasks type appears on task/me { all: true }");
      assert.equal(own!.description, undefined, "never leaks strut/tasks internal app.yaml description");
      assert.equal(own!.icon, undefined);
      assert.equal(own!.thumbnail, undefined);
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });
});

describe("Tasks in the app list: on a box with a Workers app alone", () => {
  it("seeded either way, it is listed once a Workers app is installed, and left out before", async () => {
    const restore = setEnv({ STRUT_API_KEY: KEY, STRUT_PEER_KEY: undefined });
    const root = await mkdtemp(join(tmpdir(), "strut-tasks-listed-"));
    const strut = await createStrut({ ...quiet, ...seedsOff, workspace: new WorkspaceManager(join(root, "ws")), kit: await kitForTests() });
    try {
      const names = async () => ((await (await strut.app.request("/apps", { headers: admin })).json()) as { apps: Array<{ name: string }> }).apps.map((a) => a.name);
      assert.ok(await strut.apps.get(TASKS_APP), "seeded, and served, as before");
      assert.ok(!(await names()).includes(TASKS_APP), "no workforce here: not listed");
      await installWorkersPackage((path, init) => strut.app.request(path, init), { authorization: `Bearer ${KEY}` });
      assert.ok((await names()).includes(TASKS_APP), "a Workers app: listed");
    } finally {
      await strut.close?.();
      restore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
