/**
 * AN APP PUBLISHED TO A LINKED SERVER (./publish-app.ts), over real HTTP: a
 * STADEUM as one is set up ("Others can send changes" off), ANN's Mac linked
 * as an admin's, and BO's as a member's. Ann's app goes up in one act and
 * opens there; her copy is the team's from then on, with all it had; a later
 * change replaces it there and on the other Macs.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { secp256k1 } from "@noble/curves/secp256k1";
import { linkChallenge } from "../auth.js";
import { createStrut, type Strut } from "../createStrut.js";
import { jobRoot, jobsCapability, touchJob } from "../jobs.js";
import { FileRunStore } from "../store.js";
import { kitForTests } from "../test-util/app-kit.js";
import { lnSign } from "../test-util/public-door.js";
import type { LadybugBackend } from "../graph/ladybug/backend.js";
import { ladybugWorkspaceFromEnv } from "../graph/wiring.js";
import { WorkspaceManager, type WorkspaceStore } from "../workspace.js";
import { buildRegistryTools } from "../agent-tools.js";
import type { StepContext } from "../core.js";
import type { PeersCapability } from "../peers.js";
import type { Proposal } from "../proposals.js";
import type { PushRecord } from "./pushes.js";

const KEY = "publish-api-key";
const auth = { authorization: `Bearer ${KEY}` };
const json = (body: unknown, method = "POST", extra: Record<string, string> = {}) => ({ method, headers: { ...auth, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
// What the page runs on its own tables: a page's SQL is in its code (../apps/page-sql.ts).
const SAVE = "insert into scores values ('Ann', :actor)";
const SCORES = "select * from scores";
const page = (text: string) => `const run = (sql: string) => parent.postMessage(sql, "*");\nexport default function App() { return <p onClick={() => { run(${JSON.stringify(SAVE)}); run(${JSON.stringify(SCORES)}); }}>${text}</p>; }\n`;
const FILES: Record<string, string> = {
  "app.yaml": "title: My Game\ngrants:\n  sqlite: true\n  workflows: [score-report]\n  steps: [run/list, run/launch, run/get, job/upload, job/list, job/file]\n",
  "db/001_scores.sql": "create table scores (name text primary key, by text);",
  "src/App.tsx": page("One"),
};
const STEP = `import { z, defineStep } from "strut";\nexport default defineStep({ type: "score/shout", input: z.object({}), output: z.any(), async run() { return "Ann wins"; } });\n`;
const REPORT = (says: string) => `name: score-report\ndescription: ${says}\nsteps:\n  - { id: s, type: score/shout }\n`;
const TEAM = "acme/my-game/my-game";

describe("an app published to a linked server", () => {
  const saved: Record<string, string | undefined> = {};
  let root: string;
  let stadeum: Strut;
  let ann: Strut;
  let bo: Strut;
  type Page = (type: string, config: object) => Promise<any>;
  let before1: Page;

  // Ann's Mac keeps its workspace as Peel does, in a LadybugDB file; the
  // others in plain files, so both stores move an app.
  let annGraph: LadybugBackend;
  const boot = async (dir: string, own?: { workspace: WorkspaceStore; graph: LadybugBackend }) =>
    createStrut({ ...(own ?? { workspace: new WorkspaceManager(join(root, dir)) }), store: new FileRunStore(join(root, dir, "data")), dataDir: join(root, dir, "data"), kit: await kitForTests(), serveUi: false, scheduler: false, enableChat: false, enableMcp: true, systemWorkflows: false, browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, job: false, orchestrator: false, builder: false, views: false, concepts: false, stt: false, subscriptionPoll: false });
  /** The app's page open on `strut`, as `who`: its one tool. */
  const open = async (strut: Strut, who: string, name: string): Promise<Page> => {
    const as = { headers: { ...auth, "x-strut-actor": who } };
    const at = `/apps/${encodeURIComponent(name)}/${(await strut.apps.manifestOf(name))!.version}/files`;
    const { token } = (await (await strut.app.request(at, as)).json()) as { token: string };
    const id = /name="strut-app-token" content="([^"]*)"/.exec(await (await strut.app.request(`${at}/dist/index.html?t=${encodeURIComponent(token)}`, as)).text())![1];
    return async (type, config) => {
      const text = await (await strut.app.request("/mcp", json({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { app: id, type, config } } }, "POST", { "x-strut-actor": who, accept: "application/json, text/event-stream" }))).text();
      const { result } = JSON.parse(text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? text);
      const out = JSON.parse(result.content[0].text);
      if (result.isError) throw new Error(out.error);
      return out;
    };
  };
  const names = async (strut: Strut) => ((await (await strut.app.request("/apps", { headers: auth })).json()) as { apps: Array<{ name: string }> }).apps.map((a) => a.name).filter((n) => !n.startsWith("strut/")).sort();
  const source = async (strut: Strut, name: string) => readFile(join((await strut.apps.versionDir(name))!.path, "src/App.tsx"), "utf8");
  const publish = async (strut: Strut, who: string, app: string) => {
    const res = await strut.app.request(`/apps/${encodeURIComponent(app)}/publish`, json({ to: "acme" }, "POST", { "x-strut-actor": who }));
    return { status: res.status, body: (await res.json()) as any };
  };
  const plan = async (strut: Strut, who: string, app: string) => (await (await strut.app.request(`/apps/${encodeURIComponent(app)}/publish?to=acme`, { headers: { ...auth, "x-strut-actor": who } })).json()) as any;
  const edit = async (strut: Strut, name: string, text: string, files = FILES) => {
    const res = await strut.app.request("/apps", json({ name, files: { ...files, "src/App.tsx": page(text) } }));
    assert.equal(res.status, 201, await res.text());
  };
  const until = async (what: string, check: () => Promise<boolean>) => {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail(what);
  };

  before(async () => {
    for (const k of ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"]) saved[k] = process.env[k];
    Object.assign(process.env, { STRUT_API_KEY: KEY, STRUT_PEER_KEY: "publish-peer-key", STRUT_SECRET_KEY: "publish-secret" });
    root = await mkdtemp(join(tmpdir(), "strut-publish-"));
    const kept = await ladybugWorkspaceFromEnv({}, { dataDir: join(root, "ann", "data") });
    annGraph = kept.backend;
    [stadeum, ann, bo] = await Promise.all([boot("stadeum"), boot("ann", { workspace: kept.workspace, graph: kept.backend }), boot("bo")]);
    const url = `http://127.0.0.1:${await stadeum.listen(0, "127.0.0.1")}`;
    await stadeum.app.request("/publisher", json({ name: "acme" }, "PUT"));
    // As Peel links a Mac: an admin's link says so.
    const link = async (strut: Strut, who: string, role?: "admin") => {
      const key = secp256k1.utils.randomPrivateKey();
      const { challenge } = linkChallenge({ host: new URL(url).hostname, actor: who, ...(role ? { role } : {}) })!;
      const linked = await fetch(`${url}/people/link`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challenge, key: Buffer.from(secp256k1.getPublicKey(key, true)).toString("hex"), sig: Buffer.from(lnSign(key, challenge)).toString("hex") }) });
      assert.equal(linked.status, 200, await linked.clone().text());
      const { token } = (await linked.json()) as { token: string };
      assert.equal((await strut.app.request("/peers/acme", json({ baseUrl: url, token, label: "Acme" }, "PUT"))).status, 200);
    };
    await Promise.all([link(ann, "ann", "admin"), link(bo, "bo")]);

    // Ann's app, with a workflow and a step of its own, three versions, a
    // saved score, a file, a past run and a schedule.
    const ws = ann.workspace;
    await ws.publishStep("score/shout", STEP);
    await ann.rebuildRegistry();
    await ws.publishWorkflowByContent("score-report", REPORT("Who won"));
    for (const text of ["One", "Two", "Three"]) await edit(ann, "my-game", text);
    before1 = await open(ann, "ann", "my-game");
    await before1("sqlite/exec", { sql: SAVE });
    await before1("job/upload", { job: "photos", name: "win.txt", data: Buffer.from("won").toString("base64") });
    await before1("run/launch", { workflow: "score-report", input: {} });
    await until("the first run ends", async () => (await before1("run/list", { workflow: "score-report" }))[0]?.status === "success");
  });
  after(async () => {
    await Promise.all([ann?.close(), bo?.close(), stadeum?.close()]);
    await annGraph?.close();
    await rm(root, { recursive: true, force: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("an admin's goes up at once and opens there, whatever members may send", async () => {
    const asked = await plan(ann, "ann", "my-game");
    assert.deepEqual([asked.state, asked.lands, asked.to.label, asked.refused, asked.another], ["new", "live", "Acme", undefined, undefined]);
    const sent = await publish(ann, "ann", "my-game");
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.app, sent.body.state, sent.body.there, sent.body.sync.status], [TEAM, "main", { status: "running" }, "applied"]);
    assert.deepEqual(await names(stadeum), [TEAM]);
    assert.match(await source(stadeum, TEAM), /Three/);
    const there = await open(stadeum, "cy", TEAM);
    assert.deepEqual((await there("sqlite/query", { sql: SCORES })).rows, [], "saved data is each one's own");
    await there("run/launch", { workflow: "score-report", input: {} });
    await until("it runs there", async () => (await there("run/list", { workflow: "score-report" }))[0]?.status === "success");
  });

  it("her copy is the team's from then on: one app, with its versions, data, files and runs", async () => {
    assert.deepEqual(await names(ann), [TEAM]);
    const rec = (await ann.workspace.getApp(TEAM))!;
    assert.deepEqual([Object.keys(rec.versions), rec.active, rec.upstream?.package], [["v1", "v2", "v3"], "v3", "acme/my-game"]);
    assert.match(await readFile(join((await ann.apps.versionDir(TEAM, "v1"))!.path, "src/App.tsx"), "utf8"), /One/);
    assert.equal((await plan(ann, "ann", TEAM)).state, "same");

    const now = await open(ann, "ann", TEAM);
    // The page she had open, from before, is the same app.
    for (const ask of [now, before1]) {
      assert.deepEqual((await ask("sqlite/query", { sql: SCORES })).rows, [{ name: "Ann", by: "ann" }]);
      const jobs = (await ask("job/list", {})).jobs.map((j: { job: string }) => j.job);
      assert.deepEqual(jobs, [`app/${TEAM}/photos`]);
      // As her saved data names it, and as a page does.
      for (const job of ["photos", "app/my-game/photos"]) assert.equal(Buffer.from((await ask("job/file", { job, path: "uploads/win.txt", at: 0 })).data, "base64").toString(), "won");
      const runs = await ask("run/list", { workflow: "score-report" });
      assert.deepEqual(runs.map((r: { status: string }) => r.status), ["success"]);
    }
    assert.ok(!existsSync(jobRoot(join(root, "ann", "data"), "app/my-game/photos")));
    // What it brought is the team's too, and nothing is left under the old names.
    assert.equal(await ann.workspace.getWorkflowMetadata("score-report"), null);
    assert.equal(await ann.workspace.getStepMetadata("score/shout"), null);
    const report = (await ann.workspace.getWorkflowMetadata("acme/my-game/score-report"))!;
    assert.equal(report.versions[report.active]!.upstream?.package, "acme/my-game");
  });

  it("its old name finds it, and nobody starts a second one under it", async () => {
    const got = await ann.app.request("/apps/my-game", { headers: auth });
    assert.equal(((await got.json()) as { name: string }).name, TEAM);
    const again = await ann.app.request("/apps", json({ name: "my-game", files: FILES }));
    assert.equal(again.status, 400);
    assert.match(await again.text(), /my-game is acme\/my-game\/my-game now/);
  });

  it("a second version replaces the first, there and on a teammate's Mac", async () => {
    assert.equal((await bo.app.request("/packages/subscriptions/game", json({ peer: "acme", channel: "main", package: "acme/my-game" }, "PUT", { "x-strut-actor": "bo" }))).status, 200);
    await until("bo's Mac has it", async () => (await names(bo)).includes(TEAM));
    await edit(ann, TEAM, "Four");
    const asked = await plan(ann, "ann", TEAM);
    assert.deepEqual([asked.state, asked.changes], ["changed", [{ kind: "app", name: TEAM, change: "edited" }]]);
    const sent = await publish(ann, "ann", "my-game");
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.deepEqual([sent.body.version, sent.body.there], ["1.0.1", { status: "running" }]);
    assert.match(await source(stadeum, TEAM), /Four/);
    assert.deepEqual(await names(stadeum), [TEAM]);
    await bo.subscriptions.sync("game");
    assert.match(await source(bo, TEAM), /Four/);
    assert.equal((await publish(ann, "ann", TEAM)).status, 409, "nothing changed since");
  });

  it("a member's is refused while members send nothing, and nothing changes on their Mac", async () => {
    await edit(bo, "notes", "Notes", { "app.yaml": "title: My game\n" });
    await edit(bo, TEAM, "Five");
    const asked = await plan(bo, "bo", "notes");
    assert.deepEqual([asked.state, asked.another, asked.refused.code], ["new", undefined, "release_push_off"]);
    const sent = await publish(bo, "bo", "notes");
    assert.equal(sent.status, 409);
    assert.match(sent.body.error, /^release_push_off: Acme takes no apps from its members/);
    assert.deepEqual(await names(bo), [TEAM, "notes"].sort());
  });

  it("on review, a member's waits for an admin, whose one yes opens it", async () => {
    await stadeum.app.request("/publisher", json({ membersPush: "review" }, "PUT"));
    const asked = await plan(bo, "bo", "notes");
    // Its title is My Game as well: the person is told it adds another.
    assert.deepEqual([asked.lands, asked.another], ["review", true]);
    const sent = await publish(bo, "bo", "notes");
    assert.deepEqual([sent.status, sent.body.state, sent.body.app, sent.body.there], [202, "waiting", "acme/notes/notes", undefined]);
    assert.deepEqual(await names(stadeum), [TEAM]);
    assert.deepEqual(await names(bo), [TEAM, "acme/notes/notes"]);
    assert.equal((await plan(bo, "bo", "notes")).state, "waiting");
    const { releases } = (await (await stadeum.app.request("/packages/releases", { headers: auth })).json()) as { releases: PushRecord[] };
    assert.deepEqual([releases[0]!.actor, releases[0]!.run, releases[0]!.state], ["bo", true, "waiting"]);
    // On their own link, each reads what they sent and nobody else's, an admin too.
    for (const [strut, who, packages] of [[ann, "ann", ["acme/my-game"]], [bo, "bo", ["acme/notes"]]] as const) {
      const peers = (strut.services as unknown as { peers: PeersCapability }).peers;
      const own = ((await (await peers.fetch("acme", "/packages/releases")).json()) as { releases: PushRecord[] }).releases;
      assert.deepEqual([[...new Set(own.map((r) => r.package))].sort(), own.every((r) => r.actor === who)], [packages, true], JSON.stringify(own));
    }
    // Changed again before anyone looked: it goes for review as well.
    await edit(bo, "acme/notes/notes", "Notes two", { "app.yaml": "title: My game\n" });
    assert.equal((await plan(bo, "bo", "notes")).state, "changed");
    assert.deepEqual([(await publish(bo, "bo", "notes")).body.state, (await names(bo)).length], ["waiting", 2]);
    assert.equal((await plan(bo, "bo", "notes")).state, "waiting");
    assert.equal((await stadeum.app.request(`/packages/releases/${releases[0]!.digest}/merge`, json({}))).status, 200);
    await until("the merge opens it", async () => (await names(stadeum)).includes("acme/notes/notes"));
    // bo's Mac takes the yes with the next read; his copy is the release's.
    await bo.subscriptions.syncAll();
    assert.equal((await plan(bo, "bo", "notes")).state, "changed", "his later change is still his");
    assert.match(await source(bo, "acme/notes/notes"), /Notes two/);
    assert.equal((await publish(bo, "bo", "notes")).body.version, "1.0.1");
    assert.equal((await plan(bo, "bo", "notes")).state, "waiting", "a change to an app already there waits as well");
    const next = ((await (await stadeum.app.request("/packages/releases", { headers: auth })).json()) as { releases: PushRecord[] }).releases.find((r) => r.version === "1.0.1")!;
    assert.equal((await stadeum.app.request(`/packages/releases/${next.digest}/merge`, json({}))).status, 200);
    assert.equal((await plan(bo, "bo", "notes")).state, "same", "accepted, before his Mac's next read");
    assert.deepEqual(await names(bo), [TEAM, "acme/notes/notes"]);
  });

  it("what something else here uses stays under its own name", async () => {
    const ws = ann.workspace;
    await ws.publishStep("score/shout", STEP);
    await ann.rebuildRegistry();
    await ws.publishWorkflowByContent("score-report", REPORT("Who won"));
    await ws.publishWorkflowByContent("weekly", "name: weekly\nsteps:\n  - { id: r, type: subflow, config: { workflow: score-report } }\n");
    const name = "Second_Game";
    await edit(ann, name, "Again");
    const sent = await publish(ann, "ann", name);
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    assert.equal(sent.body.app, `acme/second-game/${name}`);
    assert.ok(await ws.getWorkflowMetadata("score-report"));
    assert.ok(await ws.getStepMetadata("score/shout"));
    assert.ok(await ws.getWorkflowMetadata("acme/second-game/score-report"));
  });

  it("the assistant publishes one on a card the person accepts, and asks for none the server would refuse", async () => {
    await edit(ann, "notebook", "Notes", { "app.yaml": "title: Notebook\ndata:\n  shared: true\n" });
    const ask = async (strut: Strut, who: string, input: Record<string, unknown>) => {
      const ctx: StepContext = { runId: "r1", path: "orchestrator/turn", scope: {}, input: undefined, emit: async () => undefined, services: strut.services, registry: strut.getRegistry(), actor: who, principal: who };
      const tool = buildRegistryTools(["package/commit"], strut.getRegistry(), ctx, (d: unknown) => d, { approve: new Set(["package/commit"]), session: "s1" })["package_commit"] as unknown as { execute(input: unknown, o: unknown): Promise<any> };
      return tool.execute(input, { strutToolPath: `orchestrator/turn/${JSON.stringify(input).length}-package_commit` });
    };
    const input = { app: "notebook", to: "acme", message: "A notebook for the team" };
    const asked = await ask(ann, "ann", input);
    assert.ok(asked.proposal, JSON.stringify(asked));
    const rec = (await (ann.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(asked.proposal))!;
    assert.deepEqual([rec.title, rec.approver, rec.card?.actions?.accept], ["Publish Notebook to Acme", "admin", "Publish"]);
    assert.deepEqual(rec.card?.fields.map((f) => f.label), ["On Acme", "Here", "Saved data"]);
    await assert.rejects(ann.getRegistry()["package/commit"]!.run(input, { runId: "r1", services: ann.services, proposal: rec } as unknown as StepContext), /needs_person/);
    const done = (await (await ann.app.request(`/proposals/${rec.id}/decide`, json({ action: "accept" }, "POST", { "x-strut-actor": "ann" }))).json()) as Proposal;
    assert.deepEqual([done.status, done.result?.outcome], ["applied", "Notebook is on Acme."], JSON.stringify(done.result));
    assert.ok((await names(stadeum)).includes("acme/notebook/notebook"));
    // Nothing for a person to decide: no card.
    assert.deepEqual(await ask(ann, "ann", { ...input, message: "Again" }), { published: false, reason: "Notebook is on Acme as it is here" });
    assert.equal((await stadeum.app.request("/publisher", json({ name: "acme", membersPush: "off" }, "PUT"))).status, 200);
    await edit(bo, "list", "List", { "app.yaml": "title: List\n" });
    assert.match((await ask(bo, "bo", { app: "list", to: "acme", message: "A list" })).reason, /takes no apps from its members/);
    assert.match(await ask(bo, "bo", { app: "list", message: "A list" }), /^Error: invalid input.*go together/s);
  });

  it("waits for the app's own work, then takes its repositories, links, grants and switches along", async () => {
    const ws = ann.workspace;
    const data = join(root, "ann", "data");
    await ws.publishWorkflowByContent("studio-digest", "name: studio-digest\nsteps:\n  - { id: w, type: wait, config: { seconds: 1 } }\n");
    await ws.publishWorkflowByContent("studio-chat", "name: studio-chat\nsealed: true\nsteps:\n  - { id: a, type: log, config: { message: hi } }\n");
    await edit(ann, "studio", "Studio", { "app.yaml": "title: Studio\ngrants:\n  workflows: [studio-digest, studio-chat]\n  steps: [run/launch, run/list, job/list]\n" });
    assert.equal((await ann.app.request("/public-view", json({ apps: [{ name: "studio" }] }, "PUT"))).status, 200);
    const { token } = (await (await ann.app.request("/peers/tokens", json({ actor: "cy", apps: ["studio"] }))).json()) as { token: string };
    const cy = { headers: { authorization: `Bearer ${token}` } };
    const studio = await open(ann, "ann", "studio");
    await studio("run/launch", { workflow: "studio-chat", input: {} });
    const chats = async () => (await studio("run/list", { workflow: "studio-chat" })).map((r: { status: string }) => r.status);
    await until("the chat ends", async () => (await chats())[0] === "success");

    // While a run of it goes on, and while a job of it keeps something alive.
    const refused = async (why: string) => {
      const sent = await publish(ann, "ann", "studio");
      assert.deepEqual([sent.status, sent.body.error, (await plan(ann, "ann", "studio")).refused?.code], [409, "app_busy: Studio is still working on something: publish it once that is done", "app_busy"], why);
    };
    await studio("run/launch", { workflow: "studio-digest", input: {} });
    await refused("a run");
    await until("the digest ends", async () => (await studio("run/list", { workflow: "studio-digest" }))[0]?.status === "success");
    const jobs = jobsCapability(data);
    await jobs.hold("app/studio/code", { id: "pod", kind: "pod", release: { type: "log", input: {} } });
    await refused("a hold");
    await jobs.release("app/studio/code", "pod");

    // A repository checked out in the job, with a change nobody committed.
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
    const [cache, was] = [join(root, "cache.git"), join(jobRoot(data, "app/studio/code"), "repo")];
    await mkdir(cache);
    git(cache, "init", "-q", "--bare");
    git(cache, "update-ref", "refs/heads/main", git(cache, "commit-tree", "-m", "one", git(cache, "mktree", "--missing")));
    git(cache, "worktree", "add", "-q", "--detach", was, "main");
    await writeFile(join(was, "new.txt"), "mine");
    await touchJob(jobRoot(data, "app/studio/code"), "app/studio/code", { dir: was, cache, ref: "main" });
    await ws.setWorkflowDisabled("studio-digest", true);

    const sent = await publish(ann, "ann", "studio");
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const name = "acme/studio/studio";
    const now = join(jobRoot(data, `app/${name}/code`), "repo");
    git(cache, "worktree", "prune");
    assert.equal(git(now, "status", "--porcelain"), "?? new.txt");
    assert.ok(git(cache, "worktree", "list").includes(`${now} `));
    assert.deepEqual((await studio("job/list", {})).jobs.map((j: { job: string }) => j.job), [`app/${name}/code`]);
    assert.deepEqual(await chats(), ["success"], "the runs of a workflow a person granted it are still its own");
    assert.equal((await ws.getWorkflowMetadata("acme/studio/studio-digest"))?.disabled, true);
    assert.equal(((await (await ann.app.request("/public/apps/studio")).json()) as { name: string }).name, name);
    assert.deepEqual(((await (await ann.app.request("/apps", cy)).json()) as { apps: Array<{ name: string }> }).apps.map((a) => a.name), [name]);
    for (const as of ["studio", name]) assert.equal((await ann.app.request(`/apps/${encodeURIComponent(as)}/v1/files`, cy)).status, 200, as);
  });

  it("what fails here once the server took it leaves one app, which still knows its server", async () => {
    assert.equal((await stadeum.app.request("/publisher", json({ name: "acme", membersPush: "on" }, "PUT"))).status, 200);
    const own = bo.workspace.deleteApp;
    bo.workspace.deleteApp = async () => {
      throw new Error("disk full");
    };
    assert.ok((await publish(bo, "bo", "list")).status >= 400);
    bo.workspace.deleteApp = own;
    await bo.close();
    bo = await boot("bo");
    await bo.subscriptions.syncAll();
    const mine = (await names(bo)).filter((n) => /list/.test(n));
    assert.deepEqual([mine, (await plan(bo, "bo", "list")).state], [["acme/list/list"], "same"]);
    await edit(bo, "acme/list/list", "List two", { "app.yaml": "title: List\n" });
    const sent = await publish(bo, "bo", "list");
    assert.deepEqual([sent.status, sent.body.app, sent.body.version], [201, "acme/list/list", "1.0.1"], JSON.stringify(sent.body));
  });

  it("a move a restart cut short is finished at the next boot", async () => {
    await edit(bo, "tally", "Tally", { "app.yaml": "title: Tally\n" });
    const url = join(root, "bo", "data", "app-moves.json");
    const moves = JSON.parse(await readFile(url, "utf8")) as Record<string, string>;
    await bo.close();
    await writeFile(url, JSON.stringify({ ...moves, tally: "acme/tally/tally" }));
    bo = await boot("bo");
    assert.ok((await names(bo)).includes("acme/tally/tally"));
    assert.ok(!(await names(bo)).includes("tally"));
  });
});
