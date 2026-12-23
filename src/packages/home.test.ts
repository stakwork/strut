/**
 * A PACKAGE KEPT ON A BOX (package-homes §2): over real HTTP, a BOX makes a
 * package and Commit… releases it on its own latest, a DESKTOP follows it
 * through its link and pushes a change back, and the box — which runs its
 * own latest through a subscription to its own catalog — commits again with
 * nothing lost. A member's Commit… follows "Members can push", and a package
 * sent from elsewhere runs on the box only once an admin says yes.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import type { StepContext } from "../core.js";
import type { Proposal } from "../proposals.js";
import { buildRegistryTools } from "../steps/core/agent.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import { subscriptionProblem } from "./subscriptions.js";
import type { PushRecord } from "./pushes.js";
import { packTar } from "./archive.js";
import { readZip } from "../steps/lib/docx/_zip.js";
import { loadYaml } from "../yaml.js";

const KEY = "home-api-key";
const PEER_KEY = "home-peer-key";
const auth = { authorization: `Bearer ${KEY}` };
const json = (body: unknown, method = "POST", extra: Record<string, string> = {}) => ({ method, headers: { ...auth, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const STEP = (type: string, out: string) =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, input: z.object({}), output: z.any(), async run() { return ${JSON.stringify(out)}; } });\n`;
const FLOW = (name: string, says: string, step = "acme/tool/fetch") => `name: ${name}\ndescription: ${says}\nsteps:\n  - { id: s, type: ${step} }\n`;
type Tool = { execute: (input: unknown, o?: { strutToolPath?: string }) => Promise<unknown> };

const boot = (ws: WorkspaceManager) =>
  createStrut({
    workspace: ws,
    store: new MemoryRunStore(),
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
    subscriptionPoll: false,
  });

const saved: Record<string, string | undefined> = {};
before(() => {
  for (const k of ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"]) saved[k] = process.env[k];
  process.env["STRUT_API_KEY"] = KEY;
  process.env["STRUT_PEER_KEY"] = PEER_KEY;
  process.env["STRUT_SECRET_KEY"] = "home-secret";
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Until `check` holds, or fail saying what it last saw. */
async function until<T>(read: () => Promise<T>, check: (v: T) => boolean, what: string): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < 200; i++) {
    last = await read();
    if (check(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`${what}: last saw ${JSON.stringify(last)}`);
}

describe("subscriptionProblem: this box's own catalog", () => {
  it("takes { here: true, package } on main alone", () => {
    assert.equal(subscriptionProblem({ id: "h", here: true, package: "acme/tool" }), undefined);
    assert.equal(subscriptionProblem({ id: "h", here: true, package: "acme/tool", channel: "main" }), undefined);
    assert.match(subscriptionProblem({ id: "h", here: true, package: "acme/tool", channel: "stable" })!, /follows its latest/);
    assert.match(subscriptionProblem({ id: "h", here: true })!, /^package is/);
    assert.match(subscriptionProblem({ id: "h", here: true, package: "acme/tool", peer: "box" })!, /takes no key, url, peer or token/);
    assert.match(subscriptionProblem({ id: "h", ref: "git+https://github.com/acme/tool", here: true })!, /not both/);
  });
});

describe("a package kept on a box", () => {
  let root: string;
  let box: Strut;
  let boxWs: WorkspaceManager;
  let desk: Strut;
  let deskWs: WorkspaceManager;

  const as = (who: string) => ({ ...auth, "content-type": "application/json", "x-strut-actor": who });
  const onDesk = (path: string, body: unknown, method = "POST") => desk.app.request(path, { method, headers: as("bo"), body: JSON.stringify(body) });
  const mainOf = async (pkg = "acme/tool") => ((await (await box.app.request("/packages/catalog", { headers: auth })).json()) as { channels?: Record<string, Record<string, string>> }).channels?.["main"]?.[pkg];
  type Row = { package: string; digest?: string; version?: string; door?: string; home?: Record<string, unknown>; team?: unknown; changes?: Array<{ name: string; change: string }>; items: Array<{ name: string; modified?: boolean }> };
  const rowOf = async (strut: Strut, pkg = "acme/tool") => ((await (await strut.app.request("/packages", { headers: auth })).json()) as { packages: Row[] }).packages.find((p) => p.package === pkg);
  const said = async (ws: WorkspaceManager, workflow: string) => {
    const meta = await ws.getWorkflowMetadata(workflow);
    return /^description: (.*)$/m.exec((meta ? await ws.getWorkflowSource(workflow, meta.active) : "") ?? "")?.[1] ?? "";
  };
  const releases = async () => ((await (await box.app.request("/packages/releases", { headers: auth })).json()) as { releases: PushRecord[] }).releases;
  let n = 0;
  const edit = (ws: WorkspaceManager, workflow: string, says: string) => ws.publishWorkflow(workflow, `e${++n}`, FLOW(workflow, says));

  /** The box's agent, as `who` asks it. */
  const ctxOf = (who: string): StepContext => ({
    runId: "r1",
    path: "orchestrator/turn",
    scope: {},
    input: undefined,
    emit: async () => undefined,
    services: box.services,
    registry: box.getRegistry(),
    job: "j1",
    actor: who,
    principal: who,
  });
  /** The box's agent asks to commit; the record, with its card. */
  const propose = async (who: string, input: Record<string, unknown>) => {
    const ctx = ctxOf(who);
    const tool = buildRegistryTools(["package/commit"], box.getRegistry(), ctx, (d: unknown) => d, { approve: new Set(["package/commit"]), session: "s1" })["package_commit"] as Tool;
    const asked = (await tool.execute({ package: "acme/tool", ...input }, { strutToolPath: `orchestrator/turn/00${++n}-package_commit` })) as Record<string, unknown>;
    assert.ok(asked["proposal"], JSON.stringify(asked));
    return (await (box.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(asked["proposal"] as string))!;
  };
  /** An admin accepts (the key); a member with their own token. */
  const acceptAsAdmin = async (rec: Proposal) => (await (await box.app.request(`/proposals/${rec.id}/decide`, json({ action: "accept" }, "POST", { "x-strut-actor": "evan" }))).json()) as Proposal;
  const acceptAsMember = async (rec: Proposal, who: string) => {
    const token = ((await (await box.app.request("/peers/tokens", json({ actor: who }))).json()) as { token: string }).token;
    const res = await box.app.request(`/proposals/${rec.id}/decide`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ action: "accept" }) });
    return { status: res.status, body: (await res.json()) as Proposal & { error?: string } };
  };
  const message = async (pkg: string, msg?: string) =>
    (await box.getRegistry()["package/commit-message"]!.run({ package: pkg, ...(msg !== undefined ? { message: msg } : {}) }, ctxOf("evan"))) as { message: string | null; changed: string[] };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-home-"));
    boxWs = new WorkspaceManager(join(root, "box"));
    box = await boot(boxWs);
    const boxUrl = `http://127.0.0.1:${await box.listen(0, "127.0.0.1")}`;
    assert.equal((await box.app.request("/publisher", json({ name: "acme", membersPush: "on" }, "PUT"))).status, 200);
    deskWs = new WorkspaceManager(join(root, "bo"));
    desk = await boot(deskWs);
    const token = ((await (await box.app.request("/peers/tokens", json({ actor: "bo" }))).json()) as { token: string }).token;
    assert.equal((await onDesk("/peers/box", { baseUrl: boxUrl }, "PUT")).status, 200);
    assert.equal((await onDesk("/peers/box/people/bo", { token }, "PUT")).status, 200);
    // Made on the box, under its publisher name from the first item.
    await boxWs.publishStep("acme/tool/fetch", STEP("acme/tool/fetch", "one"));
    await boxWs.publishWorkflow("acme/tool/sync", "v1", FLOW("acme/tool/sync", "Sync it"));
    await boxWs.publishWorkflow("acme/tool/report", "v1", FLOW("acme/tool/report", "Report it"));
  });
  afterEach(async () => {
    await desk.close();
    await box.close();
    await rm(root, { recursive: true, force: true });
  });

  it("Commit… releases it here; a follower's change comes back, runs on the box, and the box's next Commit… keeps it", async () => {
    // Recent Packages names the publisher first: a new package goes under it.
    const recent = (await box.getRegistry()["package/recent"]!.run({}, ctxOf("evan"))) as { items: Array<{ name: string; what?: string }> };
    assert.equal(recent.items[0]?.name, "acme/…");

    // The message waits for the Commit… that releases it here.
    assert.deepEqual((await message("acme/tool")).changed.sort(), ["acme/tool/fetch", "acme/tool/report", "acme/tool/sync"]);
    await message("acme/tool", "A tool that fetches the issues");
    assert.equal((await message("acme/tool")).message, "A tool that fetches the issues");

    const first = await propose("evan", { message: "A tool that fetches the issues" });
    assert.equal(first.title, "Release acme/tool 1.0.0 here");
    assert.equal(first.approver, undefined, "a release here is the person's own yes");
    const applied = await acceptAsAdmin(first);
    assert.equal(applied.status, "applied", JSON.stringify(applied.result));
    assert.equal(applied.result?.outcome, "Released acme/tool 1.0.0 here.");
    const r1 = (applied.result?.output ?? {}) as { digest?: string; subscription?: string };
    assert.equal(await mainOf(), r1.digest);
    // The box runs it from its own catalog now: its items are the release, not edits.
    const kept = await rowOf(box);
    assert.deepEqual([kept?.door, kept?.digest, kept?.home, kept?.team], ["distro", r1.digest, { here: true }, undefined]);
    assert.deepEqual(kept?.items.filter((i) => i.modified), []);
    // The message and who committed are the box's record; the saved one is spent.
    assert.deepEqual(
      (await releases()).map((r) => [r.version, r.state, r.actor, r.message]),
      [["1.0.0", "main", "evan", "A tool that fetches the issues"]],
    );
    assert.equal((await message("acme/tool")).message, null);

    // bo follows it through his link, changes the report and pushes it back.
    assert.equal((await onDesk("/packages/subscriptions/tool", { peer: "box", channel: "main", package: "acme/tool" }, "PUT")).status, 200);
    assert.notEqual((await desk.subscriptions.sync("tool")).status, "error");
    assert.deepEqual((await rowOf(desk))?.home, { peer: "box" });
    await edit(deskWs, "acme/tool/report", "Report it weekly");
    const pushed = await onDesk("/packages/push", { peer: "box", package: "acme/tool" });
    assert.equal(pushed.status, 201, await pushed.clone().text());
    const r2 = (await pushed.json()) as { digest: string; version: string };
    assert.equal(r2.version, "1.0.1");

    // The box takes what landed on its latest, at once.
    await until(() => said(boxWs, "acme/tool/report"), (s) => s === "Report it weekly", "the box runs bo's change");
    assert.equal((await rowOf(box))?.digest, r2.digest);

    // The box changes another item and commits again: on bo's release, with bo's change in it.
    await edit(boxWs, "acme/tool/sync", "Sync it hourly");
    const second = await acceptAsAdmin(await propose("evan", { message: "Sync hourly" }));
    assert.equal(second.status, "applied", JSON.stringify(second.result));
    const r3 = (second.result?.output ?? {}) as { digest?: string; version?: string; base?: string };
    assert.deepEqual([r3.version, r3.base], ["1.0.2", r2.digest]);
    assert.equal(await said(boxWs, "acme/tool/report"), "Report it weekly", "bo's change is still here");

    // bo takes it: both changes, nothing lost.
    assert.equal((await desk.subscriptions.sync("tool")).status, "applied");
    assert.deepEqual([await said(deskWs, "acme/tool/sync"), await said(deskWs, "acme/tool/report")], ["Sync it hourly", "Report it weekly"]);
  });

  it("a follower's change to an item the box also edited wins, and the box's edit is set aside", async () => {
    assert.equal((await acceptAsAdmin(await propose("evan", { message: "First" }))).status, "applied");
    assert.equal((await onDesk("/packages/subscriptions/tool", { peer: "box", channel: "main", package: "acme/tool" }, "PUT")).status, 200);
    assert.notEqual((await desk.subscriptions.sync("tool")).status, "error");
    await edit(boxWs, "acme/tool/report", "Report it daily");
    await edit(deskWs, "acme/tool/report", "Report it weekly");
    assert.equal((await onDesk("/packages/push", { peer: "box", package: "acme/tool" })).status, 201);
    await until(() => said(boxWs, "acme/tool/report"), (s) => s === "Report it weekly", "the follower's change wins on the box");
    const changes = await until(
      async () => (await rowOf(box))?.changes ?? [],
      (c) => c.some((x) => x.name === "acme/tool/report" && x.change === "set-aside"),
      "the box's own edit is set aside",
    );
    assert.deepEqual(changes.map((c) => [c.name, c.change]), [["acme/tool/report", "set-aside"]]);
  });

  it("a member's Commit… follows Members can push: it waits on Review first, and is refused while it is off", async () => {
    assert.equal((await box.app.request("/publisher", json({ membersPush: "review" }, "PUT"))).status, 200);
    const asked = await propose("ann", { message: "First" });
    assert.equal(asked.approver, undefined);
    assert.equal(asked.title, "Release acme/tool 1.0.0 here");
    assert.equal(asked.summary, "First", "the message's first line, under the title");
    const waits = await acceptAsMember(asked, "ann");
    assert.equal(waits.body.status, "applied", JSON.stringify(waits.body));
    assert.equal(waits.body.result?.outcome, "acme/tool 1.0.0 waits for an admin's review here.");
    assert.equal(await mainOf(), undefined, "nothing on the latest yet");
    const [held] = await releases();
    assert.deepEqual([held?.state, held?.actor, held?.message], ["waiting", "ann", "First"]);
    // An admin merges it: the box runs it from then on.
    assert.equal((await box.app.request(`/packages/releases/${held!.digest}/merge`, json({}))).status, 200);
    await until(async () => (await box.subscriptions.get("here.acme.tool"))?.applied?.packages[0]?.digest, (d) => d === held!.digest, "the box runs the merged release");
    assert.deepEqual((await rowOf(box))?.home, { here: true });
    assert.deepEqual((await rowOf(box))?.items.filter((i) => i.modified), []);

    // Off: only an admin commits one, and a member's yes is refused.
    await edit(boxWs, "acme/tool/sync", "Sync it hourly");
    const meanwhile = await propose("ann", { message: "Hourly" });
    assert.equal((await box.app.request("/publisher", json({ membersPush: "off" }, "PUT"))).status, 200);
    const refused = await acceptAsMember(meanwhile, "ann");
    assert.equal(refused.body.status, "failed");
    assert.match(refused.body.result?.error ?? "", /^release_push_off:/);
    const offAsk = await propose("evan", { message: "Hourly" });
    assert.equal(offAsk.approver, "admin", "while members may not push, only an admin commits one here");
    assert.equal((await acceptAsMember(offAsk, "evan")).status, 403);
    assert.equal((await acceptAsAdmin(offAsk)).status, "applied");
  });

  it("a package sent from elsewhere runs on the box once an admin says yes, then each release by itself", async () => {
    await deskWs.publishStep("acme/notes/fetch", STEP("acme/notes/fetch", "n"));
    await deskWs.publishWorkflow("acme/notes/take", "v1", FLOW("acme/notes/take", "Take notes", "acme/notes/fetch"));
    const first = await onDesk("/packages/push", { peer: "box", package: "acme/notes" });
    assert.equal(first.status, 201, await first.clone().text());
    assert.ok(await mainOf("acme/notes"));
    assert.equal(await rowOf(box, "acme/notes"), undefined, "held and served, not run");
    assert.equal(await boxWs.getWorkflowMetadata("acme/notes/take"), null);

    // The admin's yes, once.
    assert.equal((await box.app.request("/packages/subscriptions/run-notes", json({ here: true, package: "acme/notes" }, "PUT"))).status, 200);
    await until(async () => (await box.subscriptions.get("run-notes"))?.applied?.packages.length, (n) => n === 1, "the box runs it");
    assert.deepEqual((await rowOf(box, "acme/notes"))?.home, { here: true });
    assert.equal(await said(boxWs, "acme/notes/take"), "Take notes");

    // The next release runs with no one asked.
    await deskWs.publishWorkflow("acme/notes/take", "v2", FLOW("acme/notes/take", "Take notes, then sum up", "acme/notes/fetch"));
    assert.equal((await onDesk("/packages/push", { peer: "box", package: "acme/notes" })).status, 201);
    await until(() => said(boxWs, "acme/notes/take"), (s) => s === "Take notes, then sum up", "the next release runs on the box");
  });

  it("a host's Commit…: the route says what it would do, and an admin's releases it here or sends the team's home", async () => {
    const commitOn = (strut: Strut, body?: unknown, headers: Record<string, string> = as("evan"), pkg = "acme/tool") =>
      strut.app.request(`/packages/${pkg}/commit`, body === undefined ? { headers } : { method: "POST", headers, body: JSON.stringify(body) });
    type Plan = { package: string; home: Record<string, unknown>; version?: string; base?: { version?: string; digest: string }; changes: Array<{ name: string; change: string; replaces?: boolean }>; message?: string; reachable?: boolean; membersPush?: string; error?: string };
    const planOf = async (strut: Strut, headers?: Record<string, string>, pkg?: string) => {
      const res = await commitOn(strut, undefined, headers, pkg);
      return { status: res.status, body: (await res.json()) as Plan };
    };

    // Kept on the box: a release here, its version counted on, the saved message to start from.
    await message("acme/tool", "A tool that fetches the issues");
    const here = await planOf(box);
    assert.equal(here.status, 200, JSON.stringify(here.body));
    assert.deepEqual([here.body.home, here.body.version, here.body.base, here.body.message], [{ here: true }, "1.0.0", undefined, "A tool that fetches the issues"]);
    assert.deepEqual(here.body.changes.map((c) => [c.name, c.change]).sort(), [["acme/tool/fetch", "new"], ["acme/tool/report", "new"], ["acme/tool/sync", "new"]]);

    // Only an admin commits here: a member's own token is refused, and a message is needed.
    const token = ((await (await box.app.request("/peers/tokens", json({ actor: "ann" }))).json()) as { token: string }).token;
    assert.equal((await commitOn(box, { message: "Mine" }, { authorization: `Bearer ${token}`, "content-type": "application/json" })).status, 403);
    assert.equal((await commitOn(box, { message: " " })).status, 400);
    assert.equal(await mainOf(), undefined, "nothing released");

    const made = await commitOn(box, { message: "A tool that fetches the issues" });
    assert.equal(made.status, 201, await made.clone().text());
    const r1 = (await made.json()) as { version: string; digest: string; state: string; to?: string };
    assert.deepEqual([r1.version, r1.state, r1.to], ["1.0.0", "main", undefined]);
    assert.equal(await mainOf(), r1.digest);
    assert.deepEqual((await releases()).map((r) => [r.version, r.actor, r.message]), [["1.0.0", "evan", "A tool that fetches the issues"]]);
    assert.equal((await planOf(box)).body.message, undefined, "the saved message is spent");

    // The team's, on bo's desk: it goes to the box, over bo's own link, as the box takes members' changes.
    assert.equal((await onDesk("/packages/subscriptions/tool", { peer: "box", channel: "main", package: "acme/tool" }, "PUT")).status, 200);
    assert.notEqual((await desk.subscriptions.sync("tool")).status, "error");
    await edit(deskWs, "acme/tool/report", "Report it weekly");
    const team = await planOf(desk, as("bo"));
    assert.equal(team.status, 200, JSON.stringify(team.body));
    assert.deepEqual([team.body.home, team.body.base?.version, team.body.reachable, team.body.membersPush], [{ peer: "box" }, "1.0.0", true, "on"]);
    assert.deepEqual(team.body.changes.map((c) => [c.name, c.change]), [["acme/tool/report", "edited"]]);
    const sent = await commitOn(desk, { message: "Report weekly" }, as("bo"));
    assert.equal(sent.status, 201, await sent.clone().text());
    const r2 = (await sent.json()) as { version: string; state: string; to?: string };
    assert.deepEqual([r2.version, r2.state, r2.to], ["1.0.1", "main", "box"]);
    assert.deepEqual((await releases()).map((r) => [r.version, r.actor, r.message]).find((r) => r[0] === "1.0.1"), ["1.0.1", "bo", "Report weekly"]);
    await until(() => said(boxWs, "acme/tool/report"), (s) => s === "Report it weekly", "the box runs bo's change");

    // Nowhere to send it: a package nothing here keeps or follows.
    const none = await planOf(box, as("evan"), "acme/nothing");
    assert.equal(none.status, 409);
    assert.match(none.body.error!, /^package_commit_no_home: acme\/nothing is not kept here or followed from another strut server/);
    assert.equal((await commitOn(box, { message: "x" }, as("evan"), "acme/nothing")).status, 409);
  });

  it("a package under another name than the box's is kept and released here, and never goes on the store (Decided 36)", async () => {
    await boxWs.publishStep("other/thing/fetch", STEP("other/thing/fetch", "o"));
    await boxWs.publishWorkflow("other/thing/run", "v1", FLOW("other/thing/run", "Run it", "other/thing/fetch"));
    const packages = (box.services as { packages: { homePlan(pkg: string): Promise<unknown> } }).packages;
    assert.ok(await packages.homePlan("other/thing"), "kept here, whatever its name");
    await message("other/thing", "Run it");
    const card = await propose("evan", { package: "other/thing", message: "Run it" });
    assert.equal(card.title, "Release other/thing 1.0.0 here");
    const applied = await acceptAsAdmin(card);
    assert.equal(applied.status, "applied", JSON.stringify(applied.result));
    const released = (applied.result?.output ?? {}) as { digest?: string };
    assert.equal(await mainOf("other/thing"), released.digest);
    // The store binds a name to one publisher: this one can't go on it from here.
    const store = await box.app.request("/packages/channels/public", json({ package: "other/thing", digest: released.digest, public: true }, "PUT"));
    assert.equal(store.status, 409);
    assert.match(((await store.json()) as { error: string }).error, /^catalog_name_not_held: other\/thing is not under this server's publisher name, acme/);
  });

  it("a release here keeps what a build doesn't write: a schedule, a run cap, requires.git and a README (Decided 34)", async () => {
    // A release from git, with what only its own strut.yaml and files say.
    const dir = join(root, "from-git");
    const files: Record<string, string> = {
      "strut.yaml": "package: acme/sched\nversion: 1.0.0\nrequires:\n  git: true\nschedules:\n  - workflow: sync\n    trigger: { every: interval, minutes: 15 }\nmaxRunCostUsd:\n  sync: 2\n",
      "README.md": "# Sched\n",
      "workflows/sync.yaml": FLOW("acme/sched/sync", "Sync it", "acme/sched/fetch"),
      "workflows/report.yaml": FLOW("acme/sched/report", "Report it", "acme/sched/fetch"),
      "steps/fetch.ts": STEP("acme/sched/fetch", "one"),
    };
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const sent = await box.app.request("/packages/releases", { method: "POST", headers: { ...auth, "content-type": "application/x-tar" }, body: new Uint8Array(await packTar(dir, Object.keys(files).sort())) });
    assert.equal(sent.status, 201, await sent.clone().text());
    assert.equal((await box.app.request("/packages/subscriptions/run-sched", json({ here: true, package: "acme/sched" }, "PUT"))).status, 200);
    await until(async () => (await box.subscriptions.get("run-sched"))?.applied?.packages.length, (n) => n === 1, "the box runs it");

    /** A release's strut.yaml, and whether it carries the README, as the box serves it. */
    const releaseOf = async (digest: string) => {
      const zip = await box.app.request(`/packages/acme/sched/archive?digest=${encodeURIComponent(digest)}&format=zip`, { headers: auth });
      assert.equal(zip.status, 200);
      const entries = readZip(Buffer.from(await zip.arrayBuffer()));
      const manifest = loadYaml(entries.find((e) => e.name === "strut.yaml")!.data.toString("utf8")) as Record<string, unknown>;
      return { manifest, readme: entries.some((e) => e.name === "README.md") };
    };
    const kept = (r: { manifest: Record<string, unknown>; readme: boolean }) => [
      r.manifest["schedules"],
      r.manifest["maxRunCostUsd"],
      (r.manifest["requires"] as { git?: boolean } | undefined)?.git,
      r.readme,
    ];
    const expected = [[{ workflow: "sync", trigger: { every: "interval", minutes: 15 } }], { sync: 2 }, true, true];

    // Commit… on the box: the build writes the workflows, and the rest comes from 1.0.0.
    await boxWs.publishWorkflow("acme/sched/report", "w1", FLOW("acme/sched/report", "Report it weekly", "acme/sched/fetch"));
    const made = await box.app.request("/packages/acme/sched/commit", { method: "POST", headers: as("evan"), body: JSON.stringify({ message: "Weekly" }) });
    assert.equal(made.status, 201, await made.clone().text());
    const r1 = (await made.json()) as { version: string; digest: string };
    assert.equal(r1.version, "1.0.1");
    assert.deepEqual(kept(await releaseOf(r1.digest)), expected);

    // A follower's Commit… sends it home with the same, built on 1.0.1.
    assert.equal((await onDesk("/packages/subscriptions/sched", { peer: "box", channel: "main", package: "acme/sched" }, "PUT")).status, 200);
    assert.notEqual((await desk.subscriptions.sync("sched")).status, "error");
    await until(async () => (await rowOf(desk, "acme/sched"))?.version, (v) => v === "1.0.1", "the desk runs 1.0.1");
    await deskWs.publishWorkflow("acme/sched/sync", "w1", FLOW("acme/sched/sync", "Sync it hourly", "acme/sched/fetch"));
    const back = await desk.app.request("/packages/acme/sched/commit", { method: "POST", headers: as("bo"), body: JSON.stringify({ message: "Hourly" }) });
    assert.equal(back.status, 201, await back.clone().text());
    const r2 = (await back.json()) as { version: string; digest: string; to?: string };
    assert.deepEqual([r2.version, r2.to], ["1.0.2", "box"]);
    assert.deepEqual(kept(await releaseOf(r2.digest)), expected);
  });
});
