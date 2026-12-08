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
    // Under another publisher's name.
    const other = await build("other/thing", "1.0.0", "x");
    const out = await push(other.tar);
    assert.equal(out.status, 400);
    assert.match(out.body.error!, /^release_refused: other\/thing is not under this strut server's publisher acme/);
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
    assert.match(rec.summary!, /Changed since the release it was built on: .*fetch\.ts/);
    assert.equal((await accept(rec.id)).status, "applied");
    assert.equal((await catalog()).channels?.["main"]?.["acme/tool"], v1.digest);

    // Release the latest: stable takes it.
    asked = (await gated("package/release").execute({ package: "acme/tool" }, { strutToolPath: "orchestrator/turn/002-package_release" })) as Record<string, unknown>;
    assert.equal(asked["title"], "Release acme/tool 1.0.0");
    rec = await record(asked["proposal"] as string);
    assert.match(rec.summary!, /^Puts acme\/tool 1\.0\.0 out to everyone who follows released packages/);
    assert.equal((await accept(rec.id)).status, "applied");
    assert.equal((await catalog()).channels?.["stable"]?.["acme/tool"], v1.digest);
    await assert.rejects(doors.release("acme/tool", { proposal: rec.id }), /package_release_needs_person: .*is applied/, "spent");

    // A newer release, then a roll back to the first.
    const v2 = await build("acme/tool", "1.1.0", "two");
    assert.equal((await push(v2.tar, v1.digest)).status, 202);
    assert.equal((await box.app.request(`/packages/releases/${encodeURIComponent(v2.digest)}/merge`, json({}))).status, 200);
    asked = (await gated("package/release").execute({ package: "acme/tool" }, { strutToolPath: "orchestrator/turn/003-package_release" })) as Record<string, unknown>;
    assert.equal(asked["title"], "Release acme/tool 1.1.0");
    assert.equal((await accept(asked["proposal"] as string)).status, "applied");
    asked = (await gated("package/release").execute({ package: "acme/tool", digest: v1.digest }, { strutToolPath: "orchestrator/turn/004-package_release" })) as Record<string, unknown>;
    assert.equal(asked["title"], "Roll back acme/tool to 1.0.0");
    assert.equal((await accept(asked["proposal"] as string)).status, "applied");
    assert.equal((await catalog()).channels?.["stable"]?.["acme/tool"], v1.digest);
  });
});
