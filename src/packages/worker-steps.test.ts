/**
 * A PACKAGE's WORKER STEPS (`provides.worker` in its strut.yaml;
 * ./format.ts, src/apps/tools.ts `packageWorker`): a `worker: true` step
 * the package lists is called by a signed-in visitor's page with the
 * package's own reach — the server's services, behind the package's fence —
 * where any other step that call reaches has a visitor's few. Through the
 * door a worker uses, `POST /public/mcp`.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RunSummary } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import type { PublicViewCapability } from "../public-view.js";
import { kitForTests } from "../test-util/app-kit.js";
import { keySignIn, publicAppToken, setEnv, stepCall } from "../test-util/public-door.js";
import { WorkspaceManager } from "../workspace.js";
import { readPackage } from "./format.js";
import type { InstalledPackage } from "./installed.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KEY = "worker-steps-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const APP = "acme/people/desk";

/** The package's asks: a list in the process, one per server. */
interface Ask {
  id: string;
  status: string;
  workflow: string;
  runId: string;
  path: string;
  answer?: unknown;
  by?: string;
}
const STORES = ((globalThis as { __acmeDesk?: Record<string, { asks: Ask[] }> }).__acmeDesk ??= {});
const STORE = `const load = (ctx) => ((globalThis.__acmeDesk ??= {})[ctx.services.dataDir] ??= { asks: [] });`;
const step = (type: string, flags: string, input: string, body: string) =>
  `import { z, defineStep } from "strut";\n${STORE}\nexport default defineStep({ type: ${JSON.stringify(type)}, ${flags} input: ${input}, output: z.any(), async run(cfg, ctx) {${body}} });\n`;
/** What the step finds on its bag: what a visitor's call never carries, and what a worker's does. */
const BAG = `const s = ctx.services ?? {}; return { actor: ctx.actor ?? null, wake: typeof s.parking?.wake, artifacts: typeof s.artifacts?.write, payouts: !!s.payouts, storeCalls: typeof s.tasks?.next };`;

const PEOPLE: Record<string, string> = {
  "strut.yaml": "package: acme/people\nversion: 0.1.0\nrequires:\n  invites: true\nprovides:\n  human:\n    ask: ask\n    settled: settled\n  worker: [answer, whoami, invited]\n",
  "steps/ask.ts": step("acme/people/ask", "", "z.object({ task: z.string(), workflow: z.string(), runId: z.string(), path: z.string() }).passthrough()", `
    const s = load(ctx);
    let a = s.asks.find((x) => x.workflow === cfg.workflow && x.runId === cfg.runId && x.path === cfg.path);
    if (!a) { a = { id: "ask-" + (s.asks.length + 1), status: "open", workflow: cfg.workflow, runId: cfg.runId, path: cfg.path }; s.asks.push(a); }
    return a.status === "settled" ? { status: "settled", output: { answer: a.answer, by: a.by, task: a.id } } : { status: "open", id: a.id };
  `),
  "steps/settled.ts": step("acme/people/settled", "", "z.object({ id: z.string() })", `return { settled: load(ctx).asks.some((a) => a.id === cfg.id && a.status !== "open") };`),
  // A worker answers: the caller is who answered, and the run that asked is woken.
  "steps/answer.ts": step("acme/people/answer", "worker: true,", "z.object({ id: z.string(), answer: z.any() })", `
    if (!ctx.actor) throw new Error("not_signed_in");
    const a = load(ctx).asks.find((x) => x.id === cfg.id);
    if (!a || a.status !== "open") throw new Error("no open ask " + cfg.id);
    Object.assign(a, { status: "settled", answer: cfg.answer, by: ctx.actor });
    await ctx.services.artifacts.write(a.runId, "answers/" + a.id + ".json", JSON.stringify(cfg.answer));
    ctx.services.parking.wake(a.workflow, a.runId);
    return { ok: true };
  `),
  "steps/whoami.ts": step("acme/people/whoami", "worker: true,", "z.object({})", BAG),
  // The invites the caller came in by (strut's invite door): what the package's page asks first.
  "steps/invited.ts": step("acme/people/invited", "worker: true,", "z.object({ token: z.string().optional() })", `return await ctx.services.invites.take(cfg.token ? { token: cfg.token } : {});`),
  // A worker's step the manifest does not list: a visitor's call gives it a visitor's bag, as before.
  "steps/unlisted.ts": step("acme/people/unlisted", "worker: true,", "z.object({})", BAG),
  // Listed or not, a step that is no worker's is not a visitor's to call.
  "steps/plain.ts": step("acme/people/plain", "", "z.object({})", BAG),
  "apps/desk/app.yaml": "title: Desk\nworker: acme/people\ngrants:\n  steps: [acme/people/answer, acme/people/whoami, acme/people/invited, acme/people/unlisted, acme/people/plain]\n",
  "apps/desk/src/App.tsx": "export default function App() { return <p>desk</p>; }\n",
};

async function writeTree(dir: string, files: Record<string, string>): Promise<string> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
}

describe("provides.worker in strut.yaml", () => {
  let root = "";
  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-worker-format-"));
  });
  after(() => rm(root, { recursive: true, force: true }));

  it("names the package's own steps, read as their full types; a step it does not ship is refused", async () => {
    const info = await readPackage(await writeTree(join(root, "ok"), PEOPLE));
    assert.deepEqual(info.workerSteps, ["acme/people/answer", "acme/people/invited", "acme/people/whoami"]);
    const bad = { ...PEOPLE, "strut.yaml": "package: acme/people\nversion: 0.1.0\nprovides:\n  worker: [answer, task/next]\n" };
    await assert.rejects(async () => readPackage(await writeTree(join(root, "bad"), bad)), /provides\.worker: "task\/next" is not a step of the package/);
  });
});

describe("a package's worker steps, through the public door", () => {
  let root = "";
  let strut: Strut;
  let restoreEnv: (() => void) | undefined;
  let identity = "";

  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://desk.test${path}`, init);
  const call = (token: string | undefined, type: string, config: Record<string, unknown> = {}) => stepCall(req, "/public/mcp", type, config, token ? { authorization: `Bearer ${token}` } : {}, identity);
  const summaryWhen = async (wf: string, runId: string, pred: (s: RunSummary) => boolean, ms = 8000): Promise<RunSummary> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const s = await strut.store.getRunSummary(wf, runId);
      if (s && pred(s)) return s;
      if (Date.now() > deadline) throw new Error(`no summary matched (last: ${JSON.stringify(s?.status)})`);
      await sleep(10);
    }
  };

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY });
    root = await mkdtemp(join(tmpdir(), "strut-worker-steps-"));
    const workspace = new WorkspaceManager(join(root, "ws"));
    strut = await createStrut({
      workspace,
      kit: await kitForTests(),
      scheduler: false,
      serveUi: false,
      enableChat: false,
      // The app doors: a page's calls come in on `/public/mcp`.
      enableMcp: true,
      autoResume: false,
      wakeDelayMs: 0,
      views: false,
      jamie: false,
      knowledge: false,
      concepts: false,
      job: false,
      orchestrator: false,
      builder: false,
      systemWorkflows: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      stt: false,
      tasksApp: false,
    });
    const res = await req("/packages/install", { method: "POST", headers: auth, body: JSON.stringify({ ref: `file:${await writeTree(join(root, "src", "people"), PEOPLE)}` }) });
    assert.equal(res.status, 201, await res.clone().text());
    await workspace.publishWorkflow("pets", "v1", {
      steps: [
        { id: "review", type: "human", config: { task: "match" } },
        { id: "done", type: "pack", config: { same: "{{ review.answer.same }}", by: "{{ review.by }}" } },
      ],
    });
    const view = await req("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: APP }], visitors: { signIn: ["key"] } }) });
    assert.equal(view.status, 200, await view.clone().text());
    identity = await publicAppToken(req, APP);
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    restoreEnv?.();
  });

  it("Tasks out of the public view opens the package's worker page: a saved Tasks link, and an old invite's", async () => {
    // A page a worker saved: what the host reads, then the page itself.
    const info = await req("/public/apps/strut/tasks");
    assert.equal(info.status, 200, await info.clone().text());
    assert.equal(((await info.json()) as { name: string }).name, APP, "the host hosts the page the answer names");
    const doc = await req("/public/apps/strut/tasks/document");
    assert.equal(doc.status, 200);
    assert.match(await doc.text(), /<meta name="strut-worker" content="acme\/people">/);
    // A web invite staff made in strut's own Workers app, never opened: its link still opens Tasks, which is the package's page now.
    const made = await req("/tasks/invites", { method: "POST", headers: auth, body: JSON.stringify({ peel: false, name: "Ada" }) });
    assert.ok(made.ok, await made.clone().text());
    const { shortLink, app } = (await made.json()) as { shortLink: string; app: string };
    assert.equal(app, "strut/tasks");
    const open = await req(new URL(shortLink).pathname, { redirect: "manual" });
    assert.equal(open.status, 302);
    assert.equal(new URL(open.headers.get("location")!).searchParams.get("app"), "strut/tasks");
    // Nothing else stands in for anything.
    assert.equal((await req("/public/apps/acme/people/drafts")).status, 404);
  });

  it("with the package's page standing in, Tasks counts as online: an old Workers page offers no Put Tasks online, and one pressed writes nothing", async () => {
    const publicApps = async () => ((await (await req("/public-view", { headers: auth })).json()) as { surface: { apps: Array<{ name: string }> } }).surface.apps.map((a) => a.name);
    const before = await publicApps();
    // The Workers app's Tasks share (`staff/types`' `tasks`): online, so the page draws no button.
    const door = (strut.services as unknown as { publicView: PublicViewCapability }).publicView;
    assert.equal((await door.share("strut/tasks")).public, true);
    assert.equal((await door.share("acme/people/drafts")).public, false, "nothing else stands in for anything");
    // A page from before this change still presses it: the same answer, and Tasks is not written back.
    const online = await req("/tasks/online", { method: "POST", headers: auth });
    assert.equal(online.status, 200, await online.clone().text());
    assert.deepEqual(await online.json(), { app: "strut/tasks", public: true });
    assert.deepEqual(await publicApps(), before);
    assert.ok(!before.includes("strut/tasks"));
    // So the stand-in stays: a saved Tasks link still opens the package's page.
    assert.equal(((await (await req("/public/apps/strut/tasks")).json()) as { name: string }).name, APP);
  });

  it("after the move, an old web invite's person lands on the package's page and comes in by the invite there", async () => {
    // A web invite staff made in strut's own Workers app before the move, never opened.
    const made = await req("/tasks/invites", { method: "POST", headers: auth, body: JSON.stringify({ peel: false, name: "Ada" }) });
    assert.ok(made.ok, await made.clone().text());
    const { code, shortLink } = (await made.json()) as { code: string; shortLink: string };
    const short = new URL(shortLink).pathname.split("/public/i/")[1]!;
    // Its link opens Tasks with its code; the page the host loads for Tasks is the package's.
    const open = await req(`/public/i/${short}`, { redirect: "manual" });
    assert.equal(open.status, 302);
    const at = new URL(open.headers.get("location")!);
    assert.equal(at.searchParams.get("invite_code"), short);
    const page = ((await (await req(`/public/apps/${at.searchParams.get("app")}`)).json()) as { name: string }).name;
    assert.equal(page, APP);
    // The browser signs in by the code, as the web host does: the invite's person, with its name.
    const ada = await keySignIn(req, short);
    // On the package's page, the package learns she came in by that invite: its work is hers to give.
    const invited = await call(ada.token, "acme/people/invited");
    assert.deepEqual(invited.result?.["invites"]?.map((i: { code: string; app: string }) => [i.code, i.app]), [[code, "strut/tasks"]], invited.error);
    // Somebody else on the same page came in by none.
    const bob = await keySignIn(req);
    assert.deepEqual((await call(bob.token, "acme/people/invited")).result, { invites: [] });
  });

  it("says which they are on GET /packages", async () => {
    const { packages } = (await (await req("/packages", { headers: auth })).json()) as { packages: InstalledPackage[] };
    assert.deepEqual(packages.find((p) => p.package === "acme/people")!.provides?.worker, ["acme/people/answer", "acme/people/invited", "acme/people/whoami"]);
  });

  it("a listed worker step runs with the server's services for a signed-in visitor: the wake, a run's files, the person's own doors", async () => {
    const worker = await keySignIn(req);
    // The person's own payouts door is on the call; strut's own task store's worker calls, which take any actor, are not.
    assert.deepEqual(await call(worker.token, "acme/people/whoami"), { result: { actor: worker.actor, wake: "function", artifacts: "function", payouts: true, storeCalls: "undefined" } });
  });

  it("a worker's step the package does not list keeps a visitor's few, and a step that is no worker's is not a visitor's", async () => {
    const worker = await keySignIn(req);
    assert.deepEqual(await call(worker.token, "acme/people/unlisted"), { result: { actor: worker.actor, wake: "undefined", artifacts: "undefined", payouts: true, storeCalls: "function" } });
    assert.match((await call(worker.token, "acme/people/plain")).error ?? "", /step_run refused/);
  });

  it("nobody who is not signed in calls one", async () => {
    assert.match((await call(undefined, "acme/people/whoami")).error ?? "", /is a worker's: sign in first/);
    assert.match((await call(undefined, "acme/people/answer", { id: "ask-1", answer: {} })).error ?? "", /is a worker's: sign in first/);
  });

  it("end to end: a run asks the package, a signed-in visitor answers through the public door, and the run goes on", async () => {
    const launched = await req("/workflows/pets/run", { method: "POST", headers: auth, body: JSON.stringify({ input: {} }) });
    assert.equal(launched.status, 202, await launched.clone().text());
    const { runId } = (await launched.json()) as { runId: string };
    const waiting = await summaryWhen("pets", runId, (s) => s.status === "waiting");
    const id = waiting.waitingOn![0]!.slice("human:acme/people:".length);
    const worker = await keySignIn(req);
    assert.deepEqual(await call(worker.token, "acme/people/answer", { id, answer: { same: true } }), { result: { ok: true } });
    const done = await summaryWhen("pets", runId, (s) => s.status !== "waiting" && s.status !== "running");
    assert.equal(done.status, "success", JSON.stringify(done.error));
    assert.deepEqual(done.output, { same: true, by: worker.actor });
    // It wrote into the run's files, which no visitor's bag reaches.
    assert.equal(Buffer.from(await strut.services.artifacts!.read(runId, `answers/${id}.json`)).toString(), JSON.stringify({ same: true }));
    assert.equal(STORES[strut.dataDir]!.asks.find((a) => a.id === id)!.by, worker.actor);
  });
});
