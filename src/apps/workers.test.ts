import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { appIdentity, signInTicket } from "../auth.js";
import { hostConfigFromEnv } from "../server.js";
import type { RunEvent, RunSummary } from "../core.js";
import { kitForTests } from "../test-util/app-kit.js";
import { readFile } from "node:fs/promises";
import { STEP_RUN_TOOL, redactedConfig } from "./tools.js";
import { WORKERS_APP } from "./workers-app.js";
import { installWorkersPackage, PACKAGE_WORKERS_APP } from "../test-util/workers-package.js";
import { inProcessDoor, STAFF_ROUTES } from "../steps/lib/_admin-door.js";
import statsStep from "../steps/lib/staff/stats.js";
import saveTestStep from "../steps/lib/staff/save-test.js";
import { qrSvg } from "../move/link.js";

/** What `staff/types` answers of a type and of Tasks: where its work is shared. */
type Share = { public: boolean; link?: string; peelLink?: string; qrSvg?: string };
type TaskType = { name: string; share?: Share };

/**
 * The `staff/*` steps (plans/human-steps.md §9, §9.11): the task store's
 * staff routes as the box's Workers app calls them — an installed package's
 * admin app since strut stopped shipping `strut/workers` in 2026-12
 * (./workers-app.ts; here the test package, src/test-util/workers-package.ts).
 * Their door (only an admin's page shown to an admin, and `/tasks` alone);
 * the app's listing (full scope alone); its calls as an admin, a member, a
 * visitor and a peer; and that no expected answer ever reaches a run, an
 * event or the monitor. The page's own code is the package's, tested there.
 */

const KEY = "staff-app-key";
const PEER_KEY = "staff-peer-key";
const SECRET = "the-expected-answer-7f3a";
const MATCH = { type: "object", properties: { same: { type: "boolean", title: "The same pet?" }, note: { type: "string", maxLength: 200 } }, required: ["same"] };
const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, autoResume: false, wakeDelayMs: 0 } as const;
const seedsOff = { jamie: false, knowledge: false, earnings: false, job: false, orchestrator: false, builder: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false } as const;

describe("the staff door, outside a page", () => {
  it("a staff/* step refuses a workflow, a model-written page, a member's view of strut's own, and a call with no door", async () => {
    const door = { staffAdmin: { call: async () => ({ ok: true, status: 200, body: { types: [] } }) } };
    const run = (ctx: object) => statsStep.run({}, { services: door, ...ctx } as never);
    await assert.rejects(() => run({}), /an admin's/);
    await assert.rejects(() => run({ app: { name: "acme/x", version: "v1", admin: true } }), /an admin's/, "a model-written page, even granted it");
    await assert.rejects(() => run({ app: { name: "strut/earnings", version: "v1", firstParty: true } }), /an admin's/, "strut's own page shown to a member");
    await assert.rejects(() => run({ app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true } }), /an admin's/, "a package's admin app shown to a member");
    await assert.rejects(() => statsStep.run({}, { app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true, admin: true }, services: {} } as never), /door is not on this call/);
    // A package's own admin app shown to an admin (./workers-app.ts), and strut's own admin page.
    assert.deepEqual(await run({ app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true, admin: true } }), { types: [] });
    assert.deepEqual(await run({ app: { name: "strut/earnings", version: "v1", firstParty: true, admin: true } }), { types: [] });
  });

  it("the door reaches /tasks alone; a refusal comes back as the step's error, its code first", async () => {
    const sent: string[] = [];
    const door = inProcessDoor(async (req) => (sent.push(new URL(req.url).pathname), new Response(JSON.stringify({ error: "in_use: open tasks", code: "in_use" }), { status: 409 })), STAFF_ROUTES, "staff");
    await assert.rejects(() => door.call("GET", "/earnings/wallet"), /reaches its own routes alone/);
    await assert.rejects(() => door.call("GET", "/tasksx"), /reaches its own routes alone/);
    assert.deepEqual(await door.call("DELETE", "/tasks/types/pets"), { ok: false, status: 409, body: { error: "in_use: open tasks", code: "in_use" } });
    assert.deepEqual(sent, ["/tasks/types/pets"]);
    const step = (await import("../steps/lib/staff/delete-type.js")).default;
    await assert.rejects(() => step.run({ name: "pets" }, { app: { name: PACKAGE_WORKERS_APP, version: "v1", packageAdmin: true, admin: true }, services: { staffAdmin: door } } as never), /^Error: in_use: open tasks$/);
  });

  it("a step that carries an expected answer redacts it; the monitor keeps a call's config redacted", () => {
    assert.deepEqual(saveTestStep.redact, ["expected"]);
    const registry = { "staff/save-test": saveTestStep } as never;
    assert.deepEqual(redactedConfig(registry, "staff/save-test", { type: "pets", expected: { same: true } }), { type: "pets", expected: "[redacted]" });
    assert.deepEqual(redactedConfig(registry, "staff/tests", { type: "pets" }), { type: "pets" });
  });
});

// ── a strut ────────────────────────────────────────────────────────────────

const PETS = `name: pets
steps:
  - id: photo
    type: exec
    config:
      cmd: sh
      args: ["-c", "printf 'file found.txt' > found.txt && printf 'file notes.txt' > notes.txt"]
  - id: review
    type: human
    config:
      task: pets
      show:
        guess: "{{ input.guess }}"
      files: ["found.txt"]
`;

describe("the Workers app — a package's, an admin's, and its page's calls", () => {
  let strut: Strut;
  let root: string;
  const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
  /** Every event the deployment's listener heard (a host's `onRunEvent`). */
  const heard: Array<{ workflow: string; event: RunEvent }> = [];

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER_KEY;
    const kit = await kitForTests();
    root = await mkdtemp(join(tmpdir(), "strut-staff-app-"));
    const workspace = new WorkspaceManager(join(root, "ws"));
    strut = await createStrut({
      ...quiet,
      ...seedsOff,
      workspace,
      kit,
      services: { onRunEvent: async (workflow: string, event: RunEvent) => void heard.push({ workflow, event }) },
    });
    await installWorkersPackage((path, init) => strut.app.request(path, init), { authorization: `Bearer ${KEY}` });
    await workspace.publishWorkflowByContent("pets", PETS);
    const dir = join(root, "apps", "workers");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), "title: Workers\ngrants:\n  steps: [task/next, task/submit, task/skip, task/file, task/me]\n");
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>workers</p>; }\n");
    const r = await strut.apps.publish(dir, "workers", { surface: "person" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true });
    for (const [k, v] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const auth = { authorization: `Bearer ${KEY}` };
  const peer = { authorization: `Bearer ${PEER_KEY}` };
  const signIn = async (actor: string, role: "admin" | "member") => {
    const res = await strut.app.request("/auth/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ticket: signInTicket(actor, role)!.ticket }) });
    assert.equal(res.status, 200, await res.clone().text());
    return (res.headers.get("set-cookie") ?? "").split(";")[0]!;
  };
  /** A page's call through a door, as its host relays it: `{ result }` or `{ error }`. */
  const door = async (path: string, headers: Record<string, string>, type: string, config: Record<string, unknown> = {}, app = appIdentity(PACKAGE_WORKERS_APP, "v1")) => {
    const res = await strut.app.request(path, {
      method: "POST",
      headers: { "x-strut-ui": "1", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: STEP_RUN_TOOL, arguments: { type, config, app } } }),
    });
    const text = await res.text();
    if (res.status !== 200) return { error: `HTTP ${res.status}: ${text}`, result: undefined as any };
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const msg = JSON.parse(line ? line.slice(6) : text) as { result?: { isError?: boolean; content: Array<{ text: string }> }; error?: unknown };
    if (!msg.result) return { error: JSON.stringify(msg.error), result: undefined as any };
    const value = JSON.parse(msg.result.content[0]!.text) as any;
    return msg.result.isError ? { error: JSON.stringify(value) as string, result: undefined as any } : { error: undefined, result: value };
  };
  const page = (cookie: Promise<string>) => async (type: string, config: Record<string, unknown> = {}) => door("/mcp", { cookie: await cookie }, type, config);
  const summaryWhen = async (runId: string, pred: (s: RunSummary) => boolean) => {
    const deadline = Date.now() + 8000;
    for (;;) {
      const s = await strut.store.getRunSummary("pets", runId);
      if (s && pred(s)) return s;
      if (Date.now() > deadline) throw new Error(`no summary matched (last: ${JSON.stringify(s?.status)})`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("strut seeds none: the package's app is the Workers app, marked on GET /apps; a host config's `workersApp: false` is still taken and changes nothing", async () => {
    assert.equal(await strut.workspace.getApp(WORKERS_APP).catch(() => null), null);
    const listed = ((await (await strut.app.request("/apps", { headers: auth })).json()) as { apps: Array<{ name: string; workers?: true }> }).apps;
    assert.deepEqual(listed.filter((a) => a.workers).map((a) => a.name), [PACKAGE_WORKERS_APP]);
    const file = join(root, "host.json");
    await writeFile(file, JSON.stringify({ workersApp: false }));
    assert.deepEqual(hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), {});
    await writeFile(file, JSON.stringify({ workersApp: true }));
    assert.throws(() => hostConfigFromEnv({ STRUT_HOST_CONFIG: file }), /"workersApp" must be false/);
  });

  it("is an admin's: GET /apps lists it to full scope alone; its files, versions and usage refuse a member and a peer", async () => {
    const names = async (headers: Record<string, string>) => ((await (await strut.app.request("/apps", { headers })).json()) as { apps?: Array<{ name: string }> }).apps?.map((a) => a.name) ?? [];
    assert.ok((await names(auth)).includes(PACKAGE_WORKERS_APP));
    assert.ok((await names({ cookie: await signIn("ada", "admin") })).includes(PACKAGE_WORKERS_APP), "an admin's session");
    const member = await signIn("bo", "member");
    assert.ok(!(await names({ cookie: member })).includes(PACKAGE_WORKERS_APP), "never a member's");
    assert.ok(!(await names(peer)).includes(PACKAGE_WORKERS_APP), "never a peer's");
    const at = `/apps/${encodeURIComponent(PACKAGE_WORKERS_APP)}`;
    for (const path of [`${at}/v1/files`, `${at}/v1/files/dist/index.html`, `${at}/versions`, `${at}/usage`]) {
      assert.equal((await strut.app.request(path, { headers: { cookie: member, "x-strut-ui": "1" } })).status, 403, path);
      assert.notEqual((await strut.app.request(path, { headers: peer })).status, 200, path);
    }
  });

  it("an admin's page: saves a type, grants as the admin, reads the queue, the workers, a task with its run and its file", async () => {
    const admin = page(signIn("ada", "admin"));
    const saved = await admin("staff/save-type", { name: "pets", app: "workers", answer: MATCH, open: false, paySats: 10, holdHours: 24, copies: { max: 3, agree: 2 } });
    assert.equal(saved.error, undefined, saved.error);
    assert.equal(saved.result.type.changedBy, "ada", "the admin who did it");
    // A starter type (given with every invite) saves through the same step.
    const starter = await admin("staff/save-type", { name: "starter", app: "workers", answer: MATCH, open: false, starter: true });
    assert.equal(starter.error, undefined, starter.error);
    assert.equal(starter.result.type.starter, true);
    // A worker signs in and is seen; the admin grants them.
    const wc = strut.tasks.worker;
    await wc.me("w1", { app: "workers" });
    const g = await admin("staff/grant", { actor: "w1", type: "pets" });
    assert.equal(g.error, undefined, g.error);
    assert.deepEqual([g.result.worker.status, g.result.worker.grants[0].by], ["active", "ada"]);

    const res = await strut.app.request("/workflows/pets/run", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ input: { guess: "same dog" } }) });
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    await summaryWhen(runId, (s) => s.status === "waiting");

    const stats = await admin("staff/stats");
    assert.equal(stats.error, undefined, stats.error);
    const pets = stats.result.types.find((t: { type: string }) => t.type === "pets");
    // Granted to w1, and to ada, who made it (a new invite-only type is its maker's, to try it).
    assert.deepEqual([pets.waiting, pets.working, pets.granted, pets.app, pets.appProblem], [1, 0, 2, "workers", undefined]);
    const tasks = await admin("staff/tasks", { runId });
    const id = tasks.result.tasks[0].id as string;
    const one = await admin("staff/task", { id });
    assert.deepEqual(one.result.run, { status: "waiting", waitingOn: [`task:${id}`] }, "the run as it stands now");
    const f = await admin("staff/file", { task: id, path: "found.txt" });
    assert.equal(f.result.text, "file found.txt");
    assert.match((await admin("staff/file", { task: id, path: "notes.txt" })).error ?? "", /not_listed/, "the run has it; the task does not list it");

    // The worker answers; the run goes on; staff read who answered and what they earned.
    const got = (await wc.next("w1", { app: "workers" })) as { lease: string };
    await wc.submit("w1", { lease: got.lease, answer: { same: true }, app: "workers" });
    await summaryWhen(runId, (s) => s.status === "success");
    assert.deepEqual((await admin("staff/task", { id })).result.run, { status: "success" });
    assert.deepEqual((await admin("staff/tasks", { by: "w1" })).result.tasks.map((t: { id: string }) => t.id), [id]);
    const w = await admin("staff/worker", { actor: "w1" });
    assert.deepEqual([w.result.worker.balance.heldMsat, w.result.week.pets.answered, w.result.recent[0].task.id], [10_000, 1, id]);
    const workers = await admin("staff/workers");
    assert.deepEqual([workers.result.workers[0].week, workers.result.workers[0].balance.totalMsat], [1, 10_000]);
    // The Workers tab's names (plans/people-and-hosts.md §1): granted, every name on an admin's page.
    await strut.people.setName("w1", "Willa", "host");
    assert.deepEqual((await admin("people/names", { actors: ["w1", "w2"] })).result, { people: { w1: { name: "Willa" }, w2: {} } });
    const back = await admin("staff/take-back", { task: id, worker: "w1", why: "the wrong pet" });
    assert.equal(back.error, undefined, back.error);
    assert.equal(back.result.earnings[0].result, "taken");

    // 5b: the Payouts tab's four steps, granted by the app, reach the payout routes in the admin's name.
    const none = await admin("staff/payouts");
    assert.equal(none.error, undefined, none.error);
    assert.deepEqual([none.result.settings.on, none.result.payouts, none.result.today.serverLeftMsat], [false, [], 10_000_000_000]);
    const savedP = await admin("staff/save-payouts", { on: true, minSats: 10, workerDaySats: 500, serverDaySats: 5000 });
    assert.equal(savedP.error, undefined, savedP.error);
    assert.deepEqual([savedP.result.settings.on, savedP.result.settings.minSats, savedP.result.settings.changedBy], [true, 10, "ada"]);
    assert.equal((await admin("staff/payouts", { state: "stale" })).result.today.serverLeftMsat, 5_000_000);
    assert.match((await admin("staff/payout-read", { key: "ab".repeat(32) })).error ?? "", /unknown_payout/);
    assert.match((await admin("staff/payout-resolve", { key: "ab".repeat(32), action: "drop" })).error ?? "", /unknown_payout/);
    await admin("staff/save-payouts", { on: false, minSats: 1000, workerDaySats: 1_000_000, serverDaySats: 10_000_000 });

    // §9.6: a verdict through the door, in the admin's name; a mark that
    // leaves the finished run as it was.
    const events = (await strut.store.getRunEvents("pets", runId)).length;
    const summary = await strut.store.getRunSummary("pets", runId);
    assert.deepEqual((await admin("staff/tasks", { review: "none" })).result.tasks.map((t: { id: string }) => t.id), [id], "the review queue");
    const rv = await admin("staff/review", { task: id, verdict: "rejected", why: "the wrong pet" });
    assert.equal(rv.error, undefined, rv.error);
    assert.deepEqual([rv.result.worker, rv.result.review.verdict, rv.result.review.by], ["w1", "rejected", "ada"]);
    assert.equal(rv.result.earning.takenBackWhy, "the wrong pet", "taken back by staff already: the rejection takes nothing more");
    const okd = await admin("staff/review", { task: id, verdict: "ok" });
    assert.equal(okd.result.earning.takenBackWhy, "the wrong pet", "and ok never undoes a staff take-back");
    await admin("staff/review", { task: id, verdict: "rejected", why: "the wrong pet" });
    assert.equal((await admin("staff/task", { id })).result.task.leases[0].review.why, "the wrong pet");
    assert.deepEqual((await admin("staff/tasks", { review: "rejected", by: "w1" })).result.tasks.map((t: { id: string }) => t.id), [id]);
    assert.equal((await admin("staff/worker", { actor: "w1" })).result.recent[0].lease.review.verdict, "rejected", "the worker's page shows it");
    assert.match((await admin("staff/review", { task: id, verdict: "rejected" })).error ?? "", /bad_request: a rejection says why/);
    // Groups (task/reply's group): granted by the app, through the door in the
    // admin's name; this run named none.
    assert.deepEqual((await admin("staff/groups", { type: "pets" })).result, { groups: [] });
    assert.deepEqual((await admin("staff/tasks", { group: "Book one" })).result.tasks, []);
    assert.deepEqual((await admin("staff/review-group", { group: "Book one", verdict: "ok" })).result, { reviewed: 0, more: false });
    assert.match((await admin("staff/review-group", { group: "Book one", verdict: "rejected" })).error ?? "", /bad_request: a rejection says why/);
    assert.deepEqual((await admin("staff/groups", { status: "done" })).result, { groups: [] });
    assert.deepEqual((await admin("staff/groups", { status: "submitted" })).result, { groups: [] });
    assert.match((await admin("staff/group-status", { type: "pets", group: "Book one", status: "done" })).error ?? "", /unknown_group/);
    assert.match((await admin("staff/group-status", { type: "pets", group: "Book one", status: "submitted" })).error ?? "", /unknown_group/);
    // Bonuses: given with no approval, in the admin's name; read with the
    // note by staff, without it by the worker; taken back inside the hold.
    assert.match((await admin("staff/review-group", { group: "Book one", verdict: "rejected", why: "x", bonus: { sats: 5 } })).error ?? "", /bad_request: a bonus comes with ok/);
    const pv = await admin("staff/review-all", { type: "pets", verdict: "ok", bonus: { percent: 10 }, preview: true });
    assert.equal(pv.error, undefined, pv.error);
    assert.deepEqual(pv.result, { reviewed: 0, more: false, preview: { answers: 0, workers: [], totalPayMsat: 0, totalBonusMsat: 0 } }, "nothing left to review");
    const given = await admin("staff/bonus", { worker: "w1", type: "pets", sats: 5, why: "sorry about the upload bug" });
    assert.equal(given.error, undefined, given.error);
    assert.deepEqual([given.result.bonus.msat, given.result.bonus.by, given.result.bonus.why], [5_000, "ada", "sorry about the upload bug"]);
    assert.match((await admin("staff/bonus", { worker: "nobody", type: "pets", sats: 5 })).error ?? "", /unknown_worker/);
    const listed = await admin("staff/bonuses", { worker: "w1" });
    assert.deepEqual(listed.result.bonuses.map((b: { id: string }) => b.id), [given.result.bonus.id]);
    const numbers = (await admin("staff/numbers", { type: "pets" })).result.types[0];
    assert.deepEqual([numbers.bonusSats, numbers.spentSats, numbers.workers[0].bonusSats], [5, 15, 5], "spent: the answer's pay and the bonus");
    const hist = await wc.history!("w1", { app: "workers" });
    assert.deepEqual(hist.bonuses?.map((b) => b.msat), [5_000]);
    assert.ok(!JSON.stringify(hist).includes("upload bug"), "the note is the admins' alone");
    const tb = await admin("staff/take-back-bonus", { id: given.result.bonus.id, why: "a slip" });
    assert.equal(tb.error, undefined, tb.error);
    assert.equal(tb.result.result, "taken");
    assert.match((await admin("staff/take-back-bonus", { id: "nope", why: "x" })).error ?? "", /unknown_bonus/);
    assert.equal((await strut.store.getRunEvents("pets", runId)).length, events, "the run is not touched");
    assert.deepEqual(await strut.store.getRunSummary("pets", runId), summary);
  });

  it("staff/types answers each type's share and Tasks': not public, then public with its links on the request's base and a QR of the Peel link", async () => {
    const cookie = await signIn("ada", "admin");
    // As mcp's /lab proxies it: another host, a mount path.
    const lab = { cookie, "x-forwarded-host": "box.example", "x-forwarded-proto": "https", "x-forwarded-prefix": "/lab" };
    const answer = async () => {
      const r = await door("/mcp", lab, "staff/types");
      assert.equal(r.error, undefined, r.error);
      return r.result as { types: TaskType[]; tasks?: Share };
    };
    const types = async () => (await answer()).types.find((t: { name: string }) => t.name === "pets") as TaskType;
    assert.deepEqual((await types()).share, { public: false }, "workers is not in the public view: no links");
    assert.deepEqual((await answer()).tasks, { public: false }, "nor is Tasks, which every invite opens");
    const put = await strut.app.request("/public-view", { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ apps: [{ name: "workers" }, { name: "strut/tasks" }] }) });
    assert.equal(put.status, 200, await put.clone().text());
    const share = (await types()).share!;
    const link = "https://box.example/lab/?app=workers&solo=1&public=1";
    assert.deepEqual([share.public, share.link, share.peelLink], [true, link, `peel://open?url=${encodeURIComponent(link)}`]);
    assert.equal(share.qrSvg, qrSvg(share.peelLink!), "the QR is the Peel link's");
    const tasks = (await answer()).tasks!;
    assert.deepEqual([tasks.public, tasks.link], [true, "https://box.example/lab/?app=strut%2Ftasks&solo=1&public=1"]);
    assert.equal(tasks.qrSvg, qrSvg(tasks.peelLink!));
    await strut.app.request("/public-view", { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ apps: [] }) });
  });

  it("a member's session on the same page, a visitor and a peer are refused every staff/* step", async () => {
    const member = page(signIn("bo", "member"));
    const configs: Record<string, Record<string, unknown>> = {
      "staff/grant": { actor: "x", type: "pets" },
      "staff/save-type": { name: "x", app: "workers", answer: MATCH },
      "staff/review": { task: "t1", verdict: "ok" },
      "staff/review-group": { group: "g", verdict: "ok" },
      "staff/review-all": { type: "pets", verdict: "ok" },
      "staff/bonus": { worker: "w1", type: "pets", sats: 5 },
      "staff/take-back-bonus": { id: "b", why: "x" },
      "staff/group-status": { type: "pets", group: "g", status: "done" },
    };
    for (const type of ["staff/stats", "staff/types", "staff/workers", "staff/tests", "staff/save-type", "staff/grant", "staff/review", "staff/groups", "staff/review-group", "staff/group-status", "staff/review-all", "staff/bonus", "staff/bonuses", "staff/take-back-bonus"]) {
      const r = await member(type, configs[type] ?? {});
      assert.ok(r.error, type);
      assert.match(r.error, /admin/, type);
    }
    // A visitor: the Workers app is not in the public view (and its steps are an admin's).
    const visitor = await door("/public/mcp", {}, "staff/stats");
    assert.ok(visitor.error, "a visitor gets nothing");
    assert.ok((await door("/public/mcp", {}, "staff/review", { task: "t1", verdict: "ok" })).error, "nor a verdict");
    // A peer: its key holds no full scope here.
    const p = await door("/mcp", peer, "staff/stats");
    assert.ok(p.error, "a peer gets nothing");
    assert.ok((await door("/mcp", peer, "staff/review", { task: "t1", verdict: "ok" })).error, "nor a verdict");
    for (const path of ["/tasks/stats", "/tasks/types", "/tasks/workers/w1", "/tasks?by=w1", "/tasks?review=none", "/tasks/groups"]) {
      assert.equal((await strut.app.request(path, { headers: peer })).status, 403, path);
      assert.equal((await strut.app.request(path, { headers: { cookie: await signIn("bo", "member") } })).status, 403, path);
    }
    // The route itself: full scope only (§9.12, 3).
    const put = { method: "PUT", body: JSON.stringify({ verdict: "ok" }) };
    for (const headers of [peer, { cookie: await signIn("bo", "member"), "x-strut-ui": "1" }]) {
      assert.equal((await strut.app.request("/tasks/t1/review", { ...put, headers: { ...headers, "content-type": "application/json" } })).status, 403, JSON.stringify(Object.keys(headers)));
    }
    assert.equal((await strut.app.request("/tasks/t1/review", { ...put, headers: { "content-type": "application/json" } })).status, 401, "no key");
    assert.equal((await strut.app.request("/tasks/t1/review", { ...put, headers: { ...auth, "content-type": "application/json" } })).status, 404, "the key reaches it: no task t1");
    // A group's status: the same gate.
    const post = { method: "POST", body: JSON.stringify({ type: "pets", group: "g", status: "done" }) };
    for (const headers of [peer, { cookie: await signIn("bo", "member"), "x-strut-ui": "1" }]) {
      assert.equal((await strut.app.request("/tasks/groups/status", { ...post, headers: { ...headers, "content-type": "application/json" } })).status, 403, JSON.stringify(Object.keys(headers)));
    }
    assert.equal((await strut.app.request("/tasks/groups/status", { ...post, headers: { "content-type": "application/json" } })).status, 401, "no key");
    const reached = await strut.app.request("/tasks/groups/status", { ...post, headers: { ...auth, "content-type": "application/json" } });
    assert.deepEqual([reached.status, ((await reached.json()) as { code: string }).code], [404, "unknown_group"], "the key reaches it: no group g");
  });

  it("an expected answer and a grader's note never reach a run, an event or the monitor", async () => {
    const admin = page(signIn("ada", "admin"));
    await admin("staff/save-type", { name: "pets", app: "workers", answer: MATCH, tests: { qualify: 0, rate: 1, newRate: 1 } });
    const made = await admin("staff/save-test", { type: "pets", show: { guess: "a cat" }, expected: { same: false, note: SECRET } });
    assert.equal(made.error, undefined, made.error);
    const id = made.result.test.id as string;
    assert.equal((await admin("staff/tests", { type: "pets" })).result.tests.find((t: { id: string }) => t.id === id).expected.note, SECRET, "the page reads it");
    assert.equal((await admin("staff/test", { id })).result.test.expected.note, SECRET);
    await admin("staff/save-test", { id, expected: { same: true, note: SECRET } });
    // Refused calls, enough of them for the monitor to keep an example of each.
    for (let i = 0; i < 25; i++) await admin("staff/save-test", { type: "pets", expected: { same: "no", note: SECRET } });
    const tasks = await admin("staff/tasks", { status: "settled" });
    await admin("staff/test-from-task", { task: tasks.result.tasks[0].id, expected: { same: true, note: SECRET } });

    const text = (v: unknown) => JSON.stringify(v);
    assert.ok(!heard.some((h) => text(h.event).includes(SECRET)), "no event a listener hears holds it");
    // An admin's answered call reaches no listener (a member's refused one
    // does, and carries nothing but the refusal).
    const answered = heard.filter((h) => h.event.type === "step.end" && /staff\./.test(h.event.path ?? ""));
    assert.deepEqual(answered.map((h) => h.event.path), [], "an admin page's calls hand the listener no event");
    // Nothing on disk holds it but the task store's own file: no run, no
    // run log, no monitor file, no history.
    const kept: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const e of await readdir(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) {
          if (p === join(root, "ws", "tasks")) continue;
          await walk(p);
        } else if ((await readFile(p)).includes(SECRET)) kept.push(p);
      }
    };
    await walk(root);
    assert.deepEqual(kept, []);
    const report = strut.appMonitor.report(PACKAGE_WORKERS_APP);
    assert.ok(text(report).includes("staff/save-test"), "the monitor saw the calls");
    assert.ok(!text(report).includes(SECRET), "and kept no expected answer");
    assert.ok(!text(await (await strut.app.request("/tasks", { headers: auth })).json()).includes(SECRET), "GET /tasks holds none");
  });
});

describe("the staff routes with a host's own task store", () => {
  it("the test routes answer not_available and the queue 501", async () => {
    const saved = process.env["STRUT_API_KEY"];
    delete process.env["STRUT_API_KEY"];
    const root = await mkdtemp(join(tmpdir(), "strut-staff-host-"));
    try {
      const own = { types: async () => [], workers: async () => [], list: async () => [], task: async () => undefined, ensure: async () => { throw new Error("no"); } };
      const strut = await createStrut({ ...quiet, ...seedsOff, views: false, workspace: new WorkspaceManager(root), services: { tasks: own as never } });
      const tests = await strut.app.request("/tasks/tests");
      assert.equal(tests.status, 501);
      const body = (await tests.json()) as { code: string };
      assert.equal(body.code, "not_available");
      assert.equal((await strut.app.request("/tasks/stats")).status, 501);
      assert.equal((await strut.app.request("/tasks/x/files/a")).status, 501);
      await strut.close?.();
    } finally {
      if (saved !== undefined) process.env["STRUT_API_KEY"] = saved;
      await rm(root, { recursive: true, force: true });
    }
  });
});
