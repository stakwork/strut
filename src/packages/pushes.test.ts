/**
 * PUSHES (plans/private-registry.md §2) over real HTTP: a BOX that takes its
 * members' pushes, a DESKTOP that builds the package (its tar off its own
 * archive route, as `POST /packages/push` will send it) and pushes it with
 * a person token the box minted, as a link gives one, and a TEAMMATE whose
 * desktop follows `main` through its own link (§1).
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { createStrut, type Strut } from "../createStrut.js";
import type { StepContext } from "../core.js";
import type { Proposal } from "../proposals.js";
import { buildRegistryTools } from "../steps/core/agent.js";
import type { GraphBackend } from "../graph/backend.js";
import { seedStrutDomain } from "../graph/schema-seed.js";
import { testBackends } from "../graph/test-util.js";
import { GraphWorkspaceStore } from "../graph/workspace-store.js";
import { MemoryRunStore } from "../store.js";
import { WorkspaceManager } from "../workspace.js";
import type { PushRecord } from "./pushes.js";

const KEY = "push-api-key";
const PEER_KEY = "push-peer-key";
const auth = { authorization: `Bearer ${KEY}` };
const json = (body: unknown, method = "POST", extra: Record<string, string> = {}) => ({ method, headers: { ...auth, "content-type": "application/json", ...extra }, body: JSON.stringify(body) });
const STEP = (type: string, out: string) =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, input: z.object({}), output: z.any(), async run() { return ${JSON.stringify(out)}; } });\n`;
const FLOW = (name: string, step: string) => `name: ${name}\ndescription: Fetch the issues\nsteps:\n  - { id: s, type: ${step} }\n`;
type Tool = { execute: (input: unknown, o?: { strutToolPath?: string }) => Promise<unknown> };

const boot = (ws: WorkspaceManager, extra: Record<string, unknown> = {}) =>
  createStrut({
    workspace: ws,
    store: new MemoryRunStore(),
    serveUi: false,
    scheduler: false,
    enableChat: false,
    systemWorkflows: false,
    browserWorkflows: false,
    privacyWorkflows: false, mediaWorkflows: false,
    job: false,
    orchestrator: false,
    builder: false,
    views: false,
    concepts: false,
    stt: false,
    subscriptionPoll: false,
    ...extra,
  });

const saved: Record<string, string | undefined> = {};
before(() => {
  for (const k of ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY"]) saved[k] = process.env[k];
  process.env["STRUT_API_KEY"] = KEY;
  process.env["STRUT_PEER_KEY"] = PEER_KEY;
  process.env["STRUT_SECRET_KEY"] = "push-secret";
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("a box that takes its members' pushes", () => {
  let root: string;
  let box: Strut;
  let desktop: Strut;
  let desktopWs: WorkspaceManager;
  let boxUrl: string;
  const tokens: Record<string, string> = {};

  /** The package as the desktop has it now, built, and its plain tar. */
  const build = async (pkg: string, version: string, out: string) => {
    await desktopWs.publishStep(`${pkg}/fetch`, STEP(`${pkg}/fetch`, out));
    await desktopWs.publishWorkflow(`${pkg}/sync`, "v1", FLOW(`${pkg}/sync`, `${pkg}/fetch`));
    const res = await desktop.app.request("/packages/build", json({ package: pkg, version, workflows: [`${pkg}/sync`] }));
    const built = (await res.json()) as { digest: string };
    assert.equal(res.status, 201, JSON.stringify(built));
    const tar = await desktop.app.request(`/packages/${pkg}/archive?digest=${encodeURIComponent(built.digest)}&format=tar`, { headers: auth });
    assert.equal(tar.status, 200);
    return { digest: built.digest, tar: Buffer.from(await tar.arrayBuffer()) };
  };
  /** A push to the box, as `who`'s link sends it. */
  const push = async (tar: Buffer, base?: string, who = "ana") => {
    const res = await fetch(`${boxUrl}/packages/releases${base ? `?base=${encodeURIComponent(base)}` : ""}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokens[who]}`, "content-type": "application/x-tar" },
      body: tar,
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: string; current?: string | null } };
  };
  const catalog = async () => ((await (await box.app.request("/packages/catalog", { headers: auth })).json()) as { channels?: Record<string, Record<string, string>>; packages: Record<string, { releases: Array<{ version: string; digest: string; yanked?: string }> }> });
  const releases = async () => ((await (await box.app.request("/packages/releases", { headers: auth })).json()) as { releases: PushRecord[] }).releases;
  const setPush = async (membersPush: string) => {
    const res = await box.app.request("/publisher", json({ membersPush }, "PUT"));
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as { membersPush?: string };
  };

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-push-"));
    box = await boot(new WorkspaceManager(join(root, "box")));
    boxUrl = `http://127.0.0.1:${await box.listen(0, "127.0.0.1")}`;
    desktopWs = new WorkspaceManager(join(root, "desktop"));
    desktop = await boot(desktopWs);
    assert.equal((await box.app.request("/publisher", json({ name: "acme" }, "PUT"))).status, 200);
    for (const who of ["ana", "bo"]) tokens[who] = ((await (await box.app.request("/peers/tokens", json({ actor: who }))).json()) as { token: string }).token;
  });
  afterEach(async () => {
    await desktop.close();
    await box.close();
    await rm(root, { recursive: true, force: true });
  });

  it("refuses a member's push while off; on, puts it on main with who pushed it, fast-forward only, and a teammate takes it through their link", async () => {
    const v1 = await build("acme/tool", "1.0.0", "one");
    let out = await push(v1.tar);
    assert.equal(out.status, 403);
    assert.match(out.body.error!, /^release_push_off: /);
    assert.equal(((await (await box.app.request("/publisher", { headers: auth })).json()) as { membersPush?: string }).membersPush, undefined, "off by default");

    assert.equal((await setPush("on")).membersPush, "on");
    out = await push(v1.tar);
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.deepEqual([out.body["package"], out.body["version"], out.body["digest"], out.body["state"]], ["acme/tool", "1.0.0", v1.digest, "main"]);
    assert.equal((await catalog()).channels?.["main"]?.["acme/tool"], v1.digest);
    assert.deepEqual(
      (await releases()).map((r) => [r.package, r.digest, r.actor, r.state, r.base]),
      [["acme/tool", v1.digest, "ana", "main", undefined]],
    );

    // The same tree again changes nothing.
    out = await push(v1.tar);
    assert.equal(out.status, 409);
    assert.match(out.body.error!, /^release_present: /);

    // Fast-forward only: a push names what it was built on.
    const v2 = await build("acme/tool", "1.1.0", "two");
    out = await push(v2.tar);
    assert.equal(out.status, 409);
    assert.match(out.body.error!, /^release_behind: main holds acme\/tool at /);
    assert.equal(out.body.current, v1.digest);
    out = await push(v2.tar, v1.digest, "bo");
    assert.equal(out.status, 201, JSON.stringify(out.body));
    const v3 = await build("acme/tool", "1.2.0", "three");
    out = await push(v3.tar, v1.digest);
    assert.equal(out.status, 409, "main moved past it");
    assert.equal(out.body.current, v2.digest);

    // A teammate's desktop follows main through its own link (§1).
    const teammate = await boot(new WorkspaceManager(join(root, "teammate")));
    try {
      assert.equal((await teammate.app.request("/peers/box", json({ baseUrl: boxUrl }, "PUT", { "x-strut-actor": "bo" }))).status, 200);
      assert.equal((await teammate.app.request("/peers/box/people/bo", json({ token: tokens["bo"] }, "PUT", { "x-strut-actor": "bo" }))).status, 200);
      const sub = await teammate.app.request("/packages/subscriptions/tool", json({ peer: "box", channel: "main", package: "acme/tool" }, "PUT", { "x-strut-actor": "bo" }));
      assert.equal(sub.status, 200, await sub.clone().text());
      const synced = await teammate.subscriptions.sync("tool");
      assert.notEqual(synced.status, "error", synced.error);
      assert.equal((await teammate.run("acme/tool/sync", {})).output, "two");
    } finally {
      await teammate.close();
    }
  });

  it("takes a push from a person alone, under its own name, of a whole tar", async () => {
    await setPush("on");
    const v1 = await build("acme/tool", "1.0.0", "one");
    // A strut's shared peer key is not a person: the gate keeps it off.
    const asPeer = await fetch(`${boxUrl}/packages/releases`, { method: "POST", headers: { authorization: `Bearer ${PEER_KEY}` }, body: v1.tar });
    assert.equal(asPeer.status, 403);
    // Under another publisher's name: kept here too (package-homes Decided 36).
    const other = await build("other/thing", "1.0.0", "x");
    const out = await push(other.tar);
    assert.equal(out.status, 201, JSON.stringify(out.body));
    assert.equal((await catalog()).channels?.["main"]?.["other/thing"], other.digest);
    // Not a tar.
    const junk = await push(Buffer.from("not a tar at all"));
    assert.equal(junk.status, 400);
    assert.match(junk.body.error!, /^bad_package: /);
    // An admin's own push (full scope) goes in whatever the setting.
    await setPush("off");
    const res = await fetch(`${boxUrl}/packages/releases`, { method: "POST", headers: { ...auth, "content-type": "application/x-tar" }, body: v1.tar });
    assert.equal(res.status, 201, await res.clone().text());
  });

  it("holds a push for review on no channel, shows its diff, merges it onto main, and never merges one main moved past", async () => {
    await setPush("review");
    const v1 = await build("acme/tool", "1.0.0", "one");
    let out = await push(v1.tar);
    assert.equal(out.status, 202, JSON.stringify(out.body));
    assert.deepEqual([out.body["state"], out.body["waiting"]], ["waiting", true]);
    let card = await catalog();
    assert.equal(card.channels?.["main"]?.["acme/tool"], undefined, "on no channel");
    assert.equal(card.packages["acme/tool"]?.releases[0]?.yanked, "waiting for review", "held out of newest release");

    // Only an admin merges: a person token is refused at the gate.
    const asAna = await fetch(`${boxUrl}/packages/releases/${encodeURIComponent(v1.digest)}/merge`, { method: "POST", headers: { authorization: `Bearer ${tokens["ana"]}` } });
    assert.equal(asAna.status, 403);
    let res = await box.app.request(`/packages/releases/${encodeURIComponent(v1.digest)}/merge`, json({}, "POST", { "x-strut-actor": "admin" }));
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(
      (({ state, by }) => ({ state, by }))((await res.json()) as PushRecord),
      { state: "merged", by: "admin" },
    );
    card = await catalog();
    assert.equal(card.channels?.["main"]?.["acme/tool"], v1.digest);
    assert.equal(card.packages["acme/tool"]?.releases[0]?.yanked, undefined, "merged: no longer held");

    // Two members push on the same base: both wait.
    const v2 = await build("acme/tool", "1.1.0", "two");
    assert.equal((await push(v2.tar, v1.digest)).status, 202);
    const v3 = await build("acme/tool", "1.2.0", "three");
    assert.equal((await push(v3.tar, v1.digest, "bo")).status, 202);
    const listed = await releases();
    assert.deepEqual(listed.map((r) => [r.digest, r.state, r.actor]), [
      [v3.digest, "waiting", "bo"],
      [v2.digest, "waiting", "ana"],
      [v1.digest, "merged", "ana"],
    ]);

    // The diff: what ana's push changed since the release it was built on.
    res = await box.app.request(`/packages/releases/${encodeURIComponent(v2.digest)}/diff`, { headers: auth });
    assert.equal(res.status, 200, await res.clone().text());
    const diff = (await res.json()) as { base?: string; files: Array<{ path: string; status: string }>; patch: string };
    assert.equal(diff.base, v1.digest);
    assert.ok(diff.files.some((f) => f.path.endsWith("fetch.ts") && f.status === "modified"), JSON.stringify(diff.files));
    assert.match(diff.patch, /^-.*"one"/m);
    assert.match(diff.patch, /^\+.*"two"/m);

    // ana's merged; bo's was built on what main no longer holds.
    assert.equal((await box.app.request(`/packages/releases/${encodeURIComponent(v2.digest)}/merge`, json({}))).status, 200);
    res = await box.app.request(`/packages/releases/${encodeURIComponent(v3.digest)}/merge`, json({}));
    assert.equal(res.status, 409);
    const behind = (await res.json()) as { error: string; current: string };
    assert.match(behind.error, /^release_behind: /);
    assert.equal(behind.current, v2.digest);
    res = await box.app.request(`/packages/releases/${encodeURIComponent(v3.digest)}/decline`, json({}));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as PushRecord).state, "declined");
    card = await catalog();
    assert.equal(card.channels?.["main"]?.["acme/tool"], v2.digest);
    assert.equal(card.packages["acme/tool"]?.releases.find((r) => r.digest === v3.digest)?.yanked, "declined");
    assert.equal((await box.app.request(`/packages/releases/${encodeURIComponent(v3.digest)}/merge`, json({}))).status, 409, "decided");
  });

  it("package/merge and package/release: an agent asks, an admin accepts, and each door opens to that record alone", async () => {
    await setPush("review");
    const v1 = await build("acme/tool", "1.0.0", "one");
    assert.equal((await push(v1.tar)).status, 202);
    const ctx = (): StepContext => ({
      runId: "r1",
      path: "orchestrator/turn",
      scope: {},
      input: undefined,
      emit: async () => undefined,
      services: box.services,
      registry: box.getRegistry(),
      job: "j1",
      actor: "admin",
      principal: "admin",
    });
    const gated = (step: string) => buildRegistryTools([step], box.getRegistry(), ctx(), (d: unknown) => d, { approve: new Set([step]), session: "s1" })[step.replace("/", "_")] as Tool;
    const record = async (id: string): Promise<Proposal> => (await (box.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(id))!;
    const accept = async (id: string) => {
      const res = await box.app.request(`/proposals/${id}/decide`, json({ action: "accept" }));
      const body = (await res.json()) as Proposal;
      assert.equal(res.status, 200, JSON.stringify(body));
      return body;
    };
    const doors = (box.services as { packages: { release(p: string, o: { proposal: string }): Promise<unknown>; merge(d: string, o: { proposal: string }): Promise<unknown> } }).packages;

    // Never a direct call, never a forged record.
    await assert.rejects(box.getRegistry()["package/merge"]!.run({ digest: v1.digest }, ctx()), /runs only as a proposal an admin accepted/);
    await assert.rejects(doors.merge(v1.digest, { proposal: "nope" }), /package_merge_needs_person/);
    await assert.rejects(doors.release("acme/tool", { proposal: "nope" }), /package_release_needs_person/);

    // Merge: the card says whose push and what it changed.
    let asked = (await gated("package/merge").execute({ digest: v1.digest }, { strutToolPath: "orchestrator/turn/001-package_merge" })) as Record<string, unknown>;
    assert.equal(asked["status"], "pending");
    assert.equal(asked["title"], "Merge ana's push of acme/tool 1.0.0");
    let rec = await record(asked["proposal"] as string);
    assert.equal(rec.approver, "admin");
    assert.equal(rec.summary, "Onto the team's latest, where every teammate's machine takes it at its next sync.");
    assert.match(rec.card!.fields.find((f) => f.label === "Changes")!.value, /fetch\.ts/);
    assert.equal((await accept(rec.id)).status, "applied");
    assert.equal((await catalog()).channels?.["main"]?.["acme/tool"], v1.digest);

    // Release the latest: stable takes it.
    asked = (await gated("package/release").execute({ package: "acme/tool" }, { strutToolPath: "orchestrator/turn/002-package_release" })) as Record<string, unknown>;
    assert.equal(asked["title"], "Release acme/tool 1.0.0");
    rec = await record(asked["proposal"] as string);
    assert.equal(rec.summary, "Out to everyone who follows released packages from this server, at their next sync.");
    assert.equal((await accept(rec.id)).status, "applied");
    assert.equal((await catalog()).channels?.["stable"]?.["acme/tool"], v1.digest);
    await assert.rejects(doors.release("acme/tool", { proposal: rec.id }), /package_release_needs_person: .*is applied/, "spent");

    // On the store at 1.0.0 (Make public): the store shows what is Released from now on (package-homes Decided 28).
    assert.equal((await box.app.request("/packages/channels/public", json({ package: "acme/tool", digest: v1.digest, public: true }, "PUT"))).status, 200);

    // A newer release, then a roll back to the first: the store moves with each.
    const v2 = await build("acme/tool", "1.1.0", "two");
    assert.equal((await push(v2.tar, v1.digest)).status, 202);
    assert.equal((await box.app.request(`/packages/releases/${encodeURIComponent(v2.digest)}/merge`, json({}))).status, 200);
    asked = (await gated("package/release").execute({ package: "acme/tool" }, { strutToolPath: "orchestrator/turn/003-package_release" })) as Record<string, unknown>;
    assert.equal(asked["title"], "Release acme/tool 1.1.0");
    rec = await record(asked["proposal"] as string);
    assert.equal(rec.card?.fields.find((f) => f.label === "In place of")?.value, "1.0.0");
    assert.equal(rec.card?.fields.find((f) => f.label === "On the store")?.value, "too, in place of 1.0.0");
    const released = await accept(rec.id);
    assert.equal(released.status, "applied");
    assert.equal(released.result?.outcome, "Released acme/tool 1.1.0, on the store too.");
    assert.equal((await catalog()).channels?.["public"]?.["acme/tool"], v2.digest);
    const store = async () => ((await (await box.app.request("/packages/catalog?public=1")).json()) as { channels?: Record<string, Record<string, string>> }).channels?.["public"]?.["acme/tool"];
    assert.equal(await store(), v2.digest, "the public catalog, as the index reads it");
    asked = (await gated("package/release").execute({ package: "acme/tool", digest: v1.digest }, { strutToolPath: "orchestrator/turn/004-package_release" })) as Record<string, unknown>;
    assert.equal(asked["title"], "Roll back acme/tool to 1.0.0");
    assert.equal((await accept(asked["proposal"] as string)).status, "applied");
    assert.equal((await catalog()).channels?.["stable"]?.["acme/tool"], v1.digest);
    assert.equal(await store(), v1.digest, "rolled back on the store too");
  });
});

/**
 * The SENDING side (§2.6, §3): two desktops, ana's and bo's, each linked to
 * the box with its person's own token, pushing one package with
 * `POST /packages/push` and following `main`.
 */
describe("desktops pushing to their box", () => {
  let root: string;
  let box: Strut;
  let boxUrl: string;
  const desks: Record<string, { strut: Strut; ws: WorkspaceManager }> = {};

  const FLOW_SAYS = (name: string, says: string) => `name: ${name}\ndescription: ${says}\nsteps:\n  - { id: s, type: acme/tool/fetch }\n`;
  const as = (who: string) => ({ ...auth, "content-type": "application/json", "x-strut-actor": who });
  const call = (who: string, path: string, body: unknown, method = "POST") => desks[who]!.strut.app.request(path, { method, headers: as(who), body: JSON.stringify(body) });
  const pushFrom = async (who: string, extra: Record<string, unknown> = {}) => {
    const res = await call(who, "/packages/push", { peer: "box", package: "acme/tool", ...extra });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: string; digest?: string; version?: string; state?: string; base?: string; retried?: boolean; subscription?: string } };
  };
  const onMain = async () => ((await (await box.app.request("/packages/catalog", { headers: auth })).json()) as { channels?: Record<string, Record<string, string>> }).channels?.["main"]?.["acme/tool"];
  /** The active version's description of a workflow on a desktop. */
  const said = async (who: string, workflow: string) => {
    const ws = desks[who]!.ws;
    const meta = await ws.getWorkflowMetadata(workflow);
    return /^description: (.*)$/m.exec((meta ? await ws.getWorkflowSource(workflow, meta.active) : "") ?? "")?.[1] ?? "";
  };
  const installed = async (who: string) =>
    ((await (await desks[who]!.strut.app.request("/packages", { headers: auth })).json()) as { packages: Array<{ package: string; digest?: string; door?: string; team?: { peer: string; subscription: string }; changes?: Array<{ kind: string; name: string; change: string; locked?: true; replaces?: true; version?: string; at?: string }>; items: Array<{ name: string; modified?: boolean }> }> }).packages.find(
      (p) => p.package === "acme/tool",
    );
  /** The edits a desktop holds: its items that are forks. */
  const forks = async (who: string) => ((await installed(who))?.items ?? []).filter((i) => i.modified).map((i) => i.name).sort();
  const edit = (who: string, workflow: string, says: string) => desks[who]!.ws.publishWorkflow(workflow, `${who}-${randomLabel()}`, FLOW_SAYS(workflow, says));
  let n = 0;
  const randomLabel = () => `v${++n}`;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-push-desk-"));
    box = await boot(new WorkspaceManager(join(root, "box")));
    boxUrl = `http://127.0.0.1:${await box.listen(0, "127.0.0.1")}`;
    assert.equal((await box.app.request("/publisher", json({ name: "acme", membersPush: "on" }, "PUT"))).status, 200);
    for (const who of ["ana", "bo"]) {
      const ws = new WorkspaceManager(join(root, who));
      desks[who] = { strut: await boot(ws), ws };
      const token = ((await (await box.app.request("/peers/tokens", json({ actor: who }))).json()) as { token: string }).token;
      assert.equal((await call(who, "/peers/box", { baseUrl: boxUrl }, "PUT")).status, 200);
      assert.equal((await call(who, `/peers/box/people/${who}`, { token }, "PUT")).status, 200);
    }
    // ana made the package on her desktop.
    await desks["ana"]!.ws.publishStep("acme/tool/fetch", STEP("acme/tool/fetch", "one"));
    await desks["ana"]!.ws.publishWorkflow("acme/tool/sync", "v1", FLOW_SAYS("acme/tool/sync", "Sync it"));
    await desks["ana"]!.ws.publishWorkflow("acme/tool/report", "v1", FLOW_SAYS("acme/tool/report", "Report it"));
  });
  afterEach(async () => {
    for (const d of Object.values(desks)) await d.strut.close();
    await box.close();
    await rm(root, { recursive: true, force: true });
  });

  /** What is edited, new, set aside and locked on a desktop. */
  const changes = async (who: string) => ((await installed(who))?.changes ?? []).map(({ at: _at, ...c }) => c);
  const lock = (who: string, name: string, locked = true) => call(who, "/packages/acme/tool/lock", { name, locked }, "PUT");
  const poll = async (who: string) => (await desks[who]!.strut.subscriptions.sync(who === "ana" ? "box.acme.tool" : "tool")).status;
  /** A step's context on a desktop, as its person's agent has it. */
  const ctxOf = (who: string): StepContext => ({
    runId: "r1",
    path: "orchestrator/turn",
    scope: {},
    input: undefined,
    emit: async () => undefined,
    services: desks[who]!.strut.services,
    registry: desks[who]!.strut.getRegistry(),
    job: "j1",
    actor: who,
    principal: who,
  });
  /** A desktop's agent asks to push; the proposal's record, with its card. */
  const propose = async (who: string, input: Record<string, unknown> = {}) => {
    const strut = desks[who]!.strut;
    const ctx = ctxOf(who);
    await assert.rejects(strut.getRegistry()["package/push"]!.run({ peer: "box", package: "acme/tool", ...input }, ctx), /runs only as a proposal a person accepted/);
    const tool = buildRegistryTools(["package/push"], strut.getRegistry(), ctx, (d: unknown) => d, { approve: new Set(["package/push"]), session: "s1" })["package_push"] as Tool;
    const asked = (await tool.execute({ peer: "box", package: "acme/tool", ...input }, { strutToolPath: "orchestrator/turn/001-package_push" })) as Record<string, unknown>;
    assert.equal(asked["title"], "Push acme/tool to box");
    return (await (strut.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(asked["proposal"] as string))!;
  };
  const accept = async (who: string, rec: Proposal) =>
    (await (await desks[who]!.strut.app.request(`/proposals/${rec.id}/decide`, json({ action: "accept" }, "POST", { "x-strut-actor": who }))).json()) as Proposal;

  /** ana's first push, then bo follows main. */
  const start = async () => {
    const first = await pushFrom("ana");
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const sub = await call("bo", "/packages/subscriptions/tool", { peer: "box", channel: "main", package: "acme/tool" }, "PUT");
    assert.equal(sub.status, 200, await sub.clone().text());
    assert.notEqual((await desks["bo"]!.strut.subscriptions.sync("tool")).status, "error");
    return first.body;
  };

  it("pushes a package made here, follows what went in, and takes a teammate's push on top", async () => {
    const first = await start();
    assert.deepEqual([first.state, first.version, first.subscription], ["main", "1.0.0", "box.acme.tool"], "a first push is 1.0.0");
    assert.equal(first.base, undefined, "a first push builds on nothing");
    assert.equal(await onMain(), first.digest);
    // What ana made is the box's release now, not an edit of hers.
    const mine = await installed("ana");
    assert.deepEqual([mine?.door, mine?.digest, mine?.team], ["distro", first.digest, { peer: "box", subscription: "box.acme.tool" }]);
    assert.deepEqual(await forks("ana"), []);
    assert.deepEqual(await changes("ana"), []);
    assert.equal(await said("bo", "acme/tool/report"), "Report it");

    // bo's edit, pushed with no version: counted on from 1.0.0, on its base.
    await edit("bo", "acme/tool/report", "Report it weekly");
    assert.deepEqual(await changes("bo"), [{ kind: "workflow", name: "acme/tool/report", change: "edited" }]);
    const second = await pushFrom("bo");
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.deepEqual([second.body.version, second.body.base, second.body.subscription], ["1.0.1", first.digest, "tool"]);
    assert.equal(await onMain(), second.body.digest);
    assert.deepEqual(await changes("bo"), [], "bo's edit is the team's now");

    // ana takes it at her next sync.
    assert.equal(await poll("ana"), "applied");
    assert.equal(await said("ana", "acme/tool/report"), "Report it weekly");
    assert.deepEqual(await forks("ana"), []);

    // Nothing changed since: nothing to push.
    const again = await pushFrom("ana");
    assert.equal(again.status, 409);
    assert.match(again.body.error!, /^release_present: nothing changed here/);
  });

  it("takes the team's latest first: goes in on it, and when both changed one item theirs wins and hers is set aside", async () => {
    await start();
    // bo changes sync and pushes first; ana changed report meanwhile.
    await edit("bo", "acme/tool/sync", "Sync it hourly");
    const bos = await pushFrom("bo");
    assert.equal(bos.status, 201, JSON.stringify(bos.body));
    await edit("ana", "acme/tool/report", "Report it daily");
    const anas = await pushFrom("ana");
    assert.equal(anas.status, 201, JSON.stringify(anas.body));
    assert.equal(anas.body.caughtUp, true);
    assert.equal(anas.body.base, bos.body.digest, "it went in on bo's");
    assert.equal(anas.body.version, "1.0.2");
    assert.equal(await onMain(), anas.body.digest);
    assert.equal(await said("ana", "acme/tool/sync"), "Sync it hourly", "she has bo's change");
    assert.equal(await said("ana", "acme/tool/report"), "Report it daily");
    assert.deepEqual(await changes("ana"), []);

    // Both change report, and bo pushes first: ana's push takes his, sets hers aside, and stops.
    assert.equal(await poll("bo"), "applied");
    await edit("bo", "acme/tool/report", "Report it by bo");
    await edit("ana", "acme/tool/report", "Report it by ana");
    assert.equal((await pushFrom("bo")).status, 201);
    const clash = await pushFrom("ana");
    assert.equal(clash.status, 409);
    assert.match(clash.body.error!, /^release_conflict: acme\/tool\/report changed on box too: the team's is active here now, and your edit is set aside/);
    assert.equal(await said("ana", "acme/tool/report"), "Report it by bo", "the team's is active");
    const [aside] = (await installed("ana"))!.changes!;
    assert.deepEqual([aside?.kind, aside?.name, aside?.change, typeof aside?.version], ["workflow", "acme/tool/report", "set-aside", "string"]);
    // Nothing of hers is left to push.
    assert.match((await pushFrom("ana")).body.error!, /^release_present:/);

    // She picks hers back from the item's history and pushes it: over his, knowingly.
    assert.equal((await call("ana", `/workflows/${encodeURIComponent("acme/tool/report")}/active`, { version: aside!.version }, "PUT")).status, 200);
    assert.equal(await said("ana", "acme/tool/report"), "Report it by ana");
    assert.deepEqual(await changes("ana"), [{ kind: "workflow", name: "acme/tool/report", change: "edited" }]);
    assert.equal((await pushFrom("ana")).status, 201);
    assert.equal(await poll("bo"), "applied");
    assert.equal(await said("bo", "acme/tool/report"), "Report it by ana");
  });

  it("a poll between two people's pushes: the teammate's change is never replaced", async () => {
    await start();
    await edit("ana", "acme/tool/report", "Report it by ana");
    await edit("bo", "acme/tool/report", "Report it by bo");
    assert.equal((await pushFrom("bo")).status, 201);
    // ana's poll runs before she pushes: his goes in over her edit, which is set aside.
    assert.equal(await poll("ana"), "applied");
    assert.equal(await said("ana", "acme/tool/report"), "Report it by bo");
    assert.deepEqual((await changes("ana")).map((c) => [c.name, c.change]), [["acme/tool/report", "set-aside"]]);
    // Her agent reads it in Recent Packages at her next turn.
    const recent = (await desks["ana"]!.strut.getRegistry()["package/recent"]!.run({}, ctxOf("ana"))) as { items: Array<{ name: string; what: string }> };
    assert.equal(recent.items.find((i) => i.name === "acme/tool")?.what, "the team's, from box; 1 set aside by the team's change (report); v1.0.1");
    // A lock does not bring it back: that is the item's history.
    const late = await lock("ana", "acme/tool/report");
    assert.equal(late.status, 409);
    assert.match(((await late.json()) as { error: string }).error, /^lock_refused: acme\/tool\/report's edit here was set aside when the team changed it: make it active again from the item's history \(version ana-v\d+\), then lock it/);
    // Her next push carries what else she changed, and leaves his.
    await edit("ana", "acme/tool/sync", "Sync it nightly");
    const anas = await pushFrom("ana");
    assert.equal(anas.status, 201, JSON.stringify(anas.body));
    assert.equal(await poll("bo"), "applied");
    assert.equal(await said("bo", "acme/tool/report"), "Report it by bo", "his change is still the team's");
    assert.equal(await said("bo", "acme/tool/sync"), "Sync it nightly");
    assert.deepEqual(await changes("ana"), [], "the push went in: what was set aside is said once");
  });

  it("a member adds a workflow to the team's package, and it goes with the next push", async () => {
    await start();
    await desks["bo"]!.ws.publishWorkflow("acme/tool/extra", "v1", FLOW_SAYS("acme/tool/extra", "Extra"));
    assert.deepEqual(await changes("bo"), [{ kind: "workflow", name: "acme/tool/extra", change: "new" }]);
    // ana pushes first: bo's poll takes hers and leaves what he made.
    await edit("ana", "acme/tool/report", "Report it daily");
    assert.equal((await pushFrom("ana")).status, 201);
    assert.equal(await poll("bo"), "applied");
    assert.equal(await said("bo", "acme/tool/report"), "Report it daily");
    assert.equal(await said("bo", "acme/tool/extra"), "Extra");
    const bos = await pushFrom("bo");
    assert.equal(bos.status, 201, JSON.stringify(bos.body));
    assert.deepEqual(await changes("bo"), [], "what he made is the team's now");
    assert.ok((await installed("bo"))!.items.some((i) => i.name === "acme/tool/extra" && i.modified === false));
    assert.equal(await poll("ana"), "applied");
    assert.equal(await said("ana", "acme/tool/extra"), "Extra");
    // ana, who made the package, adds to it too. Once nothing here follows the team, the name rule is back.
    await desks["ana"]!.ws.publishWorkflow("acme/tool/more", "v1", FLOW_SAYS("acme/tool/more", "More"));
    assert.equal((await call("ana", "/packages/subscriptions/box.acme.tool", {}, "DELETE")).status, 200);
    await assert.rejects(desks["ana"]!.ws.publishWorkflow("acme/tool/last", "v1", FLOW_SAYS("acme/tool/last", "Last")), /package_conflict: acme\/tool\/last is under acme\/tool, an installed package/);
  });

  it("a locked edit stays through a teammate's change, and its push says it replaces theirs", async () => {
    await start();
    // Nothing to lock until it is edited.
    const none = await lock("ana", "acme/tool/report");
    assert.equal(none.status, 409);
    assert.match(((await none.json()) as { error: string }).error, /^lock_refused: acme\/tool\/report is as the team has it here/);
    await edit("ana", "acme/tool/report", "Report it by ana");
    const locked = await lock("ana", "acme/tool/report");
    assert.equal(locked.status, 200, await locked.clone().text());
    assert.deepEqual(await changes("ana"), [{ kind: "workflow", name: "acme/tool/report", change: "edited", locked: true }]);
    // Her agent's door is the same lock.
    const step = desks["ana"]!.strut.getRegistry()["package/lock"]!;
    await step.run({ package: "acme/tool", name: "acme/tool/report", locked: false }, ctxOf("ana"));
    assert.deepEqual(await changes("ana"), [{ kind: "workflow", name: "acme/tool/report", change: "edited" }]);
    await step.run({ package: "acme/tool", name: "acme/tool/report" }, ctxOf("ana"));
    await edit("bo", "acme/tool/report", "Report it by bo");
    assert.equal((await pushFrom("bo")).status, 201);
    // ana's poll: hers stays active, and says it would replace his.
    assert.equal(await poll("ana"), "applied");
    assert.equal(await said("ana", "acme/tool/report"), "Report it by ana");
    assert.deepEqual(await changes("ana"), [{ kind: "workflow", name: "acme/tool/report", change: "edited", locked: true, replaces: true }]);
    const stop = await pushFrom("ana");
    assert.equal(stop.status, 409);
    assert.match(stop.body.error!, /^release_conflict: acme\/tool\/report changed on box since your edit, which is locked here: a push replaces the team's change/);
    assert.equal(await said("ana", "acme/tool/report"), "Report it by ana");
    // Her agent asks; the card names what it replaces, and her yes sends it over his.
    const rec = await propose("ana");
    assert.deepEqual(rec.card?.fields.find((f) => f.label === "Replaces the team's change to"), { label: "Replaces the team's change to", value: "acme/tool/report", danger: true });
    assert.equal(rec.card?.fields.find((f) => f.label === "Changes")?.value, "report", "each name once, without the package's own prefix");
    const decided = await accept("ana", rec);
    assert.equal(decided.status, "applied", JSON.stringify(decided));
    assert.equal(await poll("bo"), "applied");
    assert.equal(await said("bo", "acme/tool/report"), "Report it by ana");
    // Shared, it is the team's: nothing left to lock.
    assert.deepEqual(await changes("ana"), []);
    assert.equal((await desks["ana"]!.strut.subscriptions.get("box.acme.tool"))?.locked, undefined);
  });

  it("under review, the pushed items stay the pusher's until the merge; package/push asks first", async () => {
    assert.equal((await box.app.request("/publisher", json({ membersPush: "review" }, "PUT"))).status, 200);
    const first = await pushFrom("ana", { version: "1.0.0" });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.state, "waiting");
    assert.equal(await onMain(), undefined);
    assert.equal(await installed("ana"), undefined, "nothing went in yet: the items are hers");
    // The admin merges on the box; ana's next sync takes them as the box's.
    assert.equal((await box.app.request(`/packages/releases/${encodeURIComponent(first.body.digest!)}/merge`, json({}))).status, 200);
    assert.equal(await poll("ana"), "applied");
    assert.equal((await installed("ana"))?.digest, first.body.digest);
    assert.deepEqual(await forks("ana"), []);

    // Her agent asks to push an edit; she accepts.
    await edit("ana", "acme/tool/report", "Report it monthly");
    const rec = await propose("ana");
    const field = (label: string) => rec.card?.fields.find((f) => f.label === label)?.value;
    assert.equal(field("On box"), "It waits for an admin there to review and merge it.");
    assert.equal(field("Builds on"), "1.0.0");
    assert.equal(field("Changes"), "report");
    // ana accepts on her own desktop: the push goes as her, with her link.
    const decided = await accept("ana", rec);
    assert.equal(decided.status, "applied", JSON.stringify(decided));
    const sent = decided.result!.output as { state: string; version: string; digest: string };
    assert.equal(sent.state, "waiting");
    assert.deepEqual(await forks("ana"), ["acme/tool/report"], "waiting: still her edit");

    // She keeps editing while it waits. Merged, her own push never sets her newer edit aside.
    await edit("ana", "acme/tool/report", "Report it monthly, on the 1st");
    assert.equal((await box.app.request(`/packages/releases/${encodeURIComponent(sent.digest)}/merge`, json({}))).status, 200);
    assert.equal(await poll("ana"), "applied");
    assert.equal(await said("ana", "acme/tool/report"), "Report it monthly, on the 1st");
    assert.deepEqual(await changes("ana"), [{ kind: "workflow", name: "acme/tool/report", change: "edited" }]);
  });
});

/**
 * A team's CONCEPT PAGES (§3), which have no version list: each desktop on
 * a graph of its own. Ladybug alone: Neo4j's suites share one database.
 */
const lbug = testBackends().find((tb) => tb.kind === "ladybug")!;
describe("desktops pushing a team's Concept page (ladybug)", { skip: lbug.skip }, () => {
  let root: string;
  let box: Strut;
  const desks: Record<string, { strut: Strut; ws: GraphWorkspaceStore; graph: GraphBackend }> = {};
  const as = (who: string) => ({ ...auth, "content-type": "application/json", "x-strut-actor": who });
  const call = (who: string, path: string, body: unknown, method = "POST") => desks[who]!.strut.app.request(path, { method, headers: as(who), body: JSON.stringify(body) });
  const push = async (who: string, extra: Record<string, unknown> = {}) => {
    const res = await call(who, "/packages/push", { peer: "box", package: "acme/tool", ...extra });
    return { status: res.status, body: (await res.json()) as { error?: string; version?: string } };
  };
  const node = async (who: string) => {
    const g = desks[who]!.graph;
    return (await g.query(`MATCH ${g.dialect.node("c", "Concept", { namespace: "$ns", name: "$name" })} WHERE ${g.dialect.live("c")} RETURN ${g.dialect.project("c", ["ref_id", "docs"])} AS p`, { ns: g.namespace, name: "Tool Guide" }))[0]?.["p"] as
      | { ref_id: string; docs: string }
      | undefined;
  };
  const docs = async (who: string) => (await node(who))?.docs;
  const write = async (who: string, text: string) => desks[who]!.graph.nodes.update((await node(who))!.ref_id, { set: { docs: text } });
  const poll = async (who: string) => (await desks[who]!.strut.subscriptions.sync(who === "ana" ? "box.acme.tool" : "tool")).status;
  const changes = async (who: string) =>
    (
      ((await (await desks[who]!.strut.app.request("/packages", { headers: auth })).json()) as { packages: Array<{ package: string; changes?: Array<{ kind: string; name: string; change: string; locked?: true; replaces?: true; at?: string }> }> }).packages.find(
        (p) => p.package === "acme/tool",
      )?.changes ?? []
    ).map(({ at: _at, ...c }) => c);

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-push-pages-"));
    box = await boot(new WorkspaceManager(join(root, "box")));
    const boxUrl = `http://127.0.0.1:${await box.listen(0, "127.0.0.1")}`;
    assert.equal((await box.app.request("/publisher", json({ name: "acme", membersPush: "on" }, "PUT"))).status, 200);
    for (const who of ["ana", "bo"]) {
      const graph = await lbug.open();
      await seedStrutDomain(graph);
      graph.schemas.invalidate();
      const ws = new GraphWorkspaceStore(graph, { materializeDir: join(root, who, "steps"), appsDir: join(root, who, "apps") });
      desks[who] = { strut: await boot(ws, { dataDir: join(root, who, "data") }), ws, graph };
      const token = ((await (await box.app.request("/peers/tokens", json({ actor: who }))).json()) as { token: string }).token;
      assert.equal((await call(who, "/peers/box", { baseUrl: boxUrl }, "PUT")).status, 200);
      assert.equal((await call(who, `/peers/box/people/${who}`, { token }, "PUT")).status, 200);
    }
  });
  after(async () => {
    for (const d of Object.values(desks)) {
      await d.strut.close();
      await lbug.close(d.graph);
    }
    await box.close();
    await rm(root, { recursive: true, force: true });
  });

  it("an edited page is the team's once pushed, takes a teammate's change, is set aside by one, and stays when locked", async () => {
    // ana makes the package: a step, a workflow and a page.
    await desks["ana"]!.ws.publishStep("acme/tool/fetch", STEP("acme/tool/fetch", "one"));
    await desks["ana"]!.ws.publishWorkflow("acme/tool/sync", "v1", FLOW("acme/tool/sync", "acme/tool/fetch"));
    await desks["ana"]!.graph.nodes.write({ type: "Concept", data: { name: "Tool Guide", description: "How the tool is used", docs: "Use the tool." } }, "create");
    const first = await push("ana", { workflows: ["acme/tool/sync"], concepts: ["Tool Guide"] });
    assert.deepEqual([first.status, first.body.version], [201, "1.0.0"], JSON.stringify(first.body));
    assert.deepEqual(await changes("ana"), [], "her page is the team's now");
    assert.equal((await call("bo", "/packages/subscriptions/tool", { peer: "box", channel: "main", package: "acme/tool" }, "PUT")).status, 200);
    assert.notEqual(await poll("bo"), "error");
    assert.equal(await docs("bo"), "Use the tool.");

    // ana edits it and pushes: the team's again, so a teammate's later change reaches her.
    await write("ana", "Use the tool daily.");
    assert.deepEqual(await changes("ana"), [{ kind: "concept", name: "Tool Guide", change: "edited" }]);
    assert.equal((await push("ana")).status, 201);
    assert.deepEqual(await changes("ana"), []);
    assert.equal(await poll("bo"), "applied");
    assert.equal(await docs("bo"), "Use the tool daily.");
    await write("bo", "Use the tool weekly.");
    assert.equal((await push("bo")).status, 201);
    assert.equal(await poll("ana"), "applied");
    assert.equal(await docs("ana"), "Use the tool weekly.", "before, her page was kept for good");

    // Both edit it, bo pushes first: ana's poll writes his, and hers is set aside.
    await write("bo", "By bo.");
    await write("ana", "By ana.");
    assert.equal((await push("bo")).status, 201);
    assert.equal(await poll("ana"), "applied");
    assert.equal(await docs("ana"), "By bo.");
    assert.deepEqual(await changes("ana"), [{ kind: "concept", name: "Tool Guide", change: "set-aside" }]);

    // Locked, hers stays, and its push names what it replaces.
    await write("ana", "By ana again.");
    assert.equal((await call("ana", "/packages/acme/tool/lock", { name: "Tool Guide" }, "PUT")).status, 200);
    await write("bo", "By bo again.");
    assert.equal((await push("bo")).status, 201);
    assert.equal(await poll("ana"), "applied");
    assert.equal(await docs("ana"), "By ana again.");
    assert.deepEqual(await changes("ana"), [{ kind: "concept", name: "Tool Guide", change: "edited", locked: true, replaces: true }]);
    const stop = await push("ana");
    assert.equal(stop.status, 409);
    assert.match(stop.body.error!, /^release_conflict: Tool Guide changed on box since your edit, which is locked here/);
    assert.equal((await push("ana", { replace: ["Tool Guide"] })).status, 201);
    assert.deepEqual(await changes("ana"), []);
    assert.equal(await poll("bo"), "applied");
    assert.equal(await docs("bo"), "By ana again.");
  });
});

