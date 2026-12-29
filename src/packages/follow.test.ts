/**
 * FOLLOWING A PACKAGE ANOTHER STRUT KEEPS (package-homes §2.4, §2.5), over
 * real HTTP: a BOX keeps acme/tool, a DESKTOP linked to it through its
 * person's own link finds it (the box's catalog, not what it installed),
 * follows it on an admin's yes, and sends a change back with Commit… — the
 * person's own yes over their own link. A follower on Released moves to
 * Latest before its first edit, and a write is refused when the item it
 * writes changed in the move.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut, type Strut } from "../createStrut.js";
import type { StepContext } from "../core.js";
import type { Proposal } from "../proposals.js";
import { buildRegistryTools } from "../steps/core/agent.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import type { PushRecord } from "./pushes.js";

const KEY = "follow-api-key";
const auth = { authorization: `Bearer ${KEY}` };
const json = (body: unknown, method = "POST", extra: Record<string, string> = {}) => ({ method, headers: { ...auth, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const STEP = (type: string, out: string) =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, input: z.object({}), output: z.any(), async run() { return ${JSON.stringify(out)}; } });\n`;
const FLOW = (name: string, says: string) => `name: ${name}\ndescription: ${says}\nsteps:\n  - { id: s, type: acme/tool/fetch }\n`;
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
  process.env["STRUT_PEER_KEY"] = "follow-peer-key";
  process.env["STRUT_SECRET_KEY"] = "follow-secret";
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

describe("following a package another strut keeps", () => {
  let root: string;
  let box: Strut;
  let boxWs: WorkspaceManager;
  let desk: Strut;
  let n = 0;

  /** An agent's turn on `strut`, as `who` asks it. */
  const ctxOf = (strut: Strut, who: string): StepContext => ({
    runId: "r1",
    path: "orchestrator/turn",
    scope: {},
    input: undefined,
    emit: async () => undefined,
    services: strut.services,
    registry: strut.getRegistry(),
    job: "j1",
    actor: who,
    principal: who,
  });
  /** The agent asks for `step`; the record, with its card. */
  const propose = async (strut: Strut, who: string, step: string, input: Record<string, unknown>) => {
    const name = step.replace("/", "_").replace(/-/g, "_");
    const tool = buildRegistryTools([step], strut.getRegistry(), ctxOf(strut, who), (d: unknown) => d, { approve: new Set([step]), session: "s1" })[name] as Tool;
    const asked = (await tool.execute(input, { strutToolPath: `orchestrator/turn/00${++n}-${name}` })) as Record<string, unknown>;
    assert.ok(asked["proposal"], JSON.stringify(asked));
    return (await (strut.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(asked["proposal"] as string))!;
  };
  /** An admin accepts (the key); a person with their own token on `strut`. */
  const acceptAsAdmin = async (strut: Strut, rec: Proposal) => (await (await strut.app.request(`/proposals/${rec.id}/decide`, json({ action: "accept" }, "POST", { "x-strut-actor": "evan" }))).json()) as Proposal;
  const acceptAs = async (strut: Strut, rec: Proposal, who: string) => {
    const token = ((await (await strut.app.request("/peers/tokens", json({ actor: who }))).json()) as { token: string }).token;
    const res = await strut.app.request(`/proposals/${rec.id}/decide`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ action: "accept" }) });
    return (await res.json()) as Proposal;
  };
  /** The box releases what it keeps under acme/tool on its own latest. */
  const commitOnBox = async (message: string) => {
    const applied = await acceptAsAdmin(box, await propose(box, "evan", "package/commit", { package: "acme/tool", message }));
    assert.equal(applied.status, "applied", JSON.stringify(applied.result));
    return (applied.result?.output ?? {}) as { digest: string; version: string };
  };
  const said = async (strut: Strut, workflow: string) => {
    const meta = await strut.workspace.getWorkflowMetadata(workflow);
    return /^description: (.*)$/m.exec((meta ? await strut.workspace.getWorkflowSource(workflow, meta.active) : "") ?? "")?.[1] ?? "";
  };
  type Row = { package: string; home?: Record<string, unknown>; team?: unknown };
  const rowOf = async (strut: Strut, pkg = "acme/tool") => ((await (await strut.app.request("/packages", { headers: auth })).json()) as { packages: Row[] }).packages.find((p) => p.package === pkg);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-follow-"));
    boxWs = new WorkspaceManager(join(root, "box"));
    box = await boot(boxWs);
    const boxUrl = `http://127.0.0.1:${await box.listen(0, "127.0.0.1")}`;
    assert.equal((await box.app.request("/publisher", json({ name: "acme", membersPush: "on" }, "PUT"))).status, 200);
    desk = await boot(new WorkspaceManager(join(root, "desk")));
    // The desktop's link is its person's own: the box gave bo a token, and no box token is on file.
    const token = ((await (await box.app.request("/peers/tokens", json({ actor: "bo" }))).json()) as { token: string }).token;
    assert.equal((await desk.app.request("/peers/box", json({ baseUrl: boxUrl }, "PUT"))).status, 200);
    assert.equal((await desk.app.request("/peers/box/people/bo", json({ token }, "PUT"))).status, 200);
    await boxWs.publishStep("acme/tool/fetch", STEP("acme/tool/fetch", "one"));
    await boxWs.publishWorkflow("acme/tool/sync", "v1", FLOW("acme/tool/sync", "Sync it"));
    await boxWs.publishWorkflow("acme/tool/report", "v1", FLOW("acme/tool/report", "Report it"));
  });
  afterEach(async () => {
    await desk.close();
    await box.close();
    await rm(root, { recursive: true, force: true });
  });

  it("Find lists what the box keeps; Follow is an admin's yes; Commit… goes back over the person's own link", async () => {
    const first = await commitOnBox("A tool");

    // Find: the box's catalog, through bo's own link.
    const found = (await (await desk.app.request("/packages/search?q=tool", { headers: { ...auth, "x-strut-actor": "bo" } })).json()) as { peers: Array<Record<string, unknown>>; errors: unknown[] };
    assert.deepEqual(found.peers, [{ peer: "box", package: "acme/tool", version: "1.0.0", digest: first.digest }]);
    const asked = (await desk.getRegistry()["package/search"]!.run({ query: "acme", limit: 30 }, ctxOf(desk, "bo"))) as { peers: Array<{ package: string }> };
    assert.deepEqual(asked.peers.map((p) => p.package), ["acme/tool"]);

    // Follow: an admin's yes, then it runs here as the team's.
    const follow = await propose(desk, "bo", "package/follow", { from: "box", package: "acme/tool" });
    assert.equal(follow.approver, "admin");
    assert.equal(follow.title, "Follow acme/tool from box");
    assert.equal(follow.summary, "Every release box gets of it installs here by itself.");
    assert.equal(follow.card?.fields.find((f) => f.label === "Version")?.value, "1.0.0, on box's latest");
    const followed = await acceptAsAdmin(desk, follow);
    assert.equal(followed.status, "applied", JSON.stringify(followed.result));
    assert.equal(followed.result?.outcome, "Following acme/tool from box: 1.0.0 runs here.");
    assert.equal(await said(desk, "acme/tool/sync"), "Sync it");
    assert.deepEqual((await rowOf(desk))?.home, { peer: "box" });

    // A change made here goes back with Commit…: bo's own yes, over bo's own link.
    const ver = (await desk.workspace.getWorkflowMetadata("acme/tool/sync"))!.active;
    await desk.workspace.publishWorkflow("acme/tool/sync", `${ver}-e`, FLOW("acme/tool/sync", "Sync it, twice"));
    await desk.getRegistry()["package/commit-message"]!.run({ package: "acme/tool", message: "Sync twice" }, ctxOf(desk, "bo"));
    const commit = await propose(desk, "bo", "package/commit", { package: "acme/tool", message: "Sync twice" });
    assert.equal(commit.approver, undefined, "bo's own link carries it: bo's own yes");
    assert.equal(commit.title, "Commit acme/tool to box");
    assert.equal(commit.summary, "Sync twice", "the message's first line, under the title");
    assert.equal(commit.card?.fields.find((f) => f.label === "On box")?.value, "It goes straight onto the team's latest, where every teammate's machine takes it at its next sync.");
    const sent = await acceptAs(desk, commit, "bo");
    assert.equal(sent.status, "applied", JSON.stringify(sent.result));
    assert.equal(sent.result?.outcome, "Committed acme/tool 1.0.1 to box's latest.");
    const records = ((await (await box.app.request("/packages/releases", { headers: auth })).json()) as { releases: PushRecord[] }).releases;
    const landed = records.find((r) => r.version === "1.0.1");
    assert.deepEqual([landed?.state, landed?.actor, landed?.message], ["main", "bo", "Sync twice"]);
    assert.equal(await until(() => said(box, "acme/tool/sync"), (s) => s === "Sync it, twice", "the box runs the change"), "Sync it, twice");

    // No link of their own: the box's token would carry it, so it is an admin's.
    assert.equal((await propose(desk, "cy", "package/commit", { package: "acme/tool", message: "Theirs" })).approver, "admin");
  });

  it("the first install of what a job asked to follow is that job's; a release that comes by itself is no job's", async () => {
    await commitOnBox("A tool");
    const followed = await acceptAsAdmin(desk, await propose(desk, "bo", "package/follow", { from: "box", package: "acme/tool" }));
    assert.equal(followed.status, "applied", JSON.stringify(followed.result));
    const madeBy = async () => {
      const meta = (await desk.workspace.getWorkflowMetadata("acme/tool/sync"))!;
      const { actor, job, runId } = meta.versions[meta.active]!;
      return [actor, job, runId];
    };
    assert.deepEqual(await madeBy(), ["bo", "j1", "r1"]);
    await boxWs.publishWorkflow("acme/tool/sync", "v2", FLOW("acme/tool/sync", "Sync it all"));
    await commitOnBox("All");
    assert.equal((await desk.app.request(`/packages/subscriptions/${(followed.result?.output as { subscription: string }).subscription}/sync`, { method: "POST", headers: auth })).status, 200);
    assert.equal(await said(desk, "acme/tool/sync"), "Sync it all");
    assert.deepEqual(await madeBy(), ["bo", undefined, undefined]);
  });

  it("a follower on Released moves to Latest before its first edit, and an item that changed in the move is read again", async () => {
    const first = await commitOnBox("A tool");
    assert.equal((await box.app.request("/packages/channels/stable", json({ package: "acme/tool", digest: first.digest }, "PUT"))).status, 200);
    await boxWs.publishWorkflow("acme/tool/report", "v2", FLOW("acme/tool/report", "Report it better"));
    await commitOnBox("A better report");

    // The application put bo on Released.
    assert.equal((await desk.app.request("/packages/subscriptions/tool", json({ peer: "box", package: "acme/tool", channel: "stable" }, "PUT", { "x-strut-actor": "bo" }))).status, 200);
    await until(async () => (await desk.subscriptions.get("tool"))?.applied?.packages.length, (k) => k === 1, "Released runs here");
    assert.equal(await said(desk, "acme/tool/report"), "Report it");

    // The first edit moves it to Latest; the report changed there, so this write is refused.
    const was = (await desk.workspace.getWorkflowMetadata("acme/tool/report"))!.active;
    await assert.rejects(desk.workspace.publishWorkflow("acme/tool/report", `${was}-e`, FLOW("acme/tool/report", "Report it, my way")), /package_moved_to_latest: acme\/tool was followed on its released version/);
    assert.equal((await desk.subscriptions.get("tool"))?.channel, "main");
    assert.equal(await said(desk, "acme/tool/report"), "Report it better");

    // Read again, the change goes in on the latest; another item moves nothing more.
    const now = (await desk.workspace.getWorkflowMetadata("acme/tool/report"))!.active;
    await desk.workspace.publishWorkflow("acme/tool/report", `${now}-e`, FLOW("acme/tool/report", "Report it better, my way"));
    assert.equal(await said(desk, "acme/tool/report"), "Report it better, my way");
    const sync = (await desk.workspace.getWorkflowMetadata("acme/tool/sync"))!.active;
    await desk.workspace.publishWorkflow("acme/tool/sync", `${sync}-e`, FLOW("acme/tool/sync", "Sync it, mine"));
    assert.equal(await said(desk, "acme/tool/sync"), "Sync it, mine");
  });
});
