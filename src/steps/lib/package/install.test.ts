/**
 * `package/install` (plans/marketplace.md §8, ruled 2026-10-29): an AGENT
 * asks, a PERSON accepts. Three struts over real HTTP — a publisher with a
 * public package, an index that lists it, and the strut that installs,
 * following the index — and the agent's gated tool call on the last: the
 * call is a proposal whose card carries the index's reading of the
 * package; nothing installs until the person accepts; the door behind the
 * step opens to nothing but that accepted record.
 */
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { z } from "zod";
import { createStrut, type Strut } from "../../../createStrut.js";
import type { RunEvent, StepContext } from "../../../core.js";
import { MemoryRunStore } from "../../../store.js";
import { WorkspaceManager, type WorkflowMetadata } from "../../../workspace.js";
import { buildRegistryTools } from "../../core/agent.js";
import type { Proposal } from "../../../proposals.js";
import type { IndexInfo } from "../../../packages/index.js";
import { personToken } from "../../../auth.js";

const KEY = "install-api-key";
const PEER_KEY = "install-peer-key";
const auth = { authorization: `Bearer ${KEY}` };
const json = (body: unknown, method = "POST") => ({ method, headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(body) });
const STEP = (type: string) =>
  `import { z, defineStep } from "strut";\nexport default defineStep({ type: ${JSON.stringify(type)}, description: "Fetch issues", effect: "read", secrets: ["LINEAR_API_KEY"], input: z.object({}), output: z.any(), async run(cfg, ctx) { return ctx.services.secrets.get("LINEAR_API_KEY"); } });\n`;
const FLOW = (name: string, step: string) => `name: ${name}\ndescription: Sync them\ninput:\n  team: { type: string }\nsteps:\n  - { id: s, type: ${step} }\n  - { id: say, type: llm, config: { prompt: 'summarize {{ s }}' } }\n`;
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
  for (const k of ["STRUT_API_KEY", "STRUT_PEER_KEY", "STRUT_SECRET_KEY", "STRUT_INDEX", "STRUT_PACKAGE_INDEXES"]) saved[k] = process.env[k];
  // Follow only the index each test files, never the built-in default.
  process.env["STRUT_PACKAGE_INDEXES"] = "[]";
  process.env["STRUT_API_KEY"] = KEY;
  process.env["STRUT_PEER_KEY"] = PEER_KEY;
  process.env["STRUT_SECRET_KEY"] = "install-secret";
  delete process.env["STRUT_INDEX"];
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

type Tool = { description: string; inputSchema: z.ZodTypeAny; execute: (input: unknown, o?: { strutToolPath?: string }) => Promise<unknown> };

describe("package/install — an agent asks, a person accepts", () => {
  let root: string;
  let publisher: Strut;
  let index: Strut;
  let strut: Strut;
  let catalogUrl: string;
  let publicKey: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-pkg-install-"));
    // The publisher: one public package, one private.
    const pubWs = new WorkspaceManager(join(root, "publisher"));
    await pubWs.publishStep("acme/linear/fetch", STEP("acme/linear/fetch"));
    await pubWs.publishWorkflow("acme/linear/sync", "v1", FLOW("acme/linear/sync", "acme/linear/fetch"));
    await pubWs.publishStep("acme/notion/fetch", STEP("acme/notion/fetch"));
    await pubWs.publishWorkflow("acme/notion/sync", "v1", FLOW("acme/notion/sync", "acme/notion/fetch"));
    index = await boot(new WorkspaceManager(join(root, "index")), { index: true });
    const indexUrl = `http://127.0.0.1:${await index.listen(0, "127.0.0.1")}`;
    publisher = await boot(pubWs, { peers: [{ id: "index", baseUrl: indexUrl, token: PEER_KEY }] });
    const publisherUrl = `http://127.0.0.1:${await publisher.listen(0, "127.0.0.1")}`;
    catalogUrl = `${publisherUrl}/packages/catalog?public=1`;
    const published = (await (await publisher.app.request("/packages/publish", json({ package: "acme/linear", version: "1.4.0", workflows: ["acme/linear/sync"], license: "MIT", description: "Linear issues" }))).json()) as { digest: string };
    await publisher.app.request("/packages/publish", json({ package: "acme/notion", version: "0.1.0", workflows: ["acme/notion/sync"] }));
    assert.equal((await publisher.app.request("/packages/channels/public", json({ package: "acme/linear", digest: published.digest, public: true }, "PUT"))).status, 200);
    publicKey = ((await (await publisher.app.request("/publisher", { headers: auth })).json()) as { public: string }).public;
    // The index lists the publisher and reads its archive into a page.
    const listed = (await (await index.app.request("/index/acme", json({ key: publicKey, urls: [catalogUrl] }, "PUT"))).json()) as IndexInfo;
    assert.equal(listed.crawled[0]!.derived, 1, JSON.stringify(listed.crawled));
    // The installing strut follows the index.
    strut = await boot(new WorkspaceManager(join(root, "strut")));
    const followed = await strut.app.request("/packages/indexes/idx", json({ key: listed.key, urls: [`${indexUrl}/index/catalog`] }, "PUT"));
    assert.equal(followed.status, 200, await followed.clone().text());
  });
  afterEach(async () => {
    await strut.close();
    await publisher.close();
    await index.close();
    await rm(root, { recursive: true, force: true });
  });

  /** The agent's tool ctx on the installing strut. */
  const ctx = (events: RunEvent[] = []): StepContext => ({
    runId: "r1",
    path: "orchestrator/turn",
    scope: {},
    input: undefined,
    emit: async (e) => void events.push(e),
    services: strut.services,
    registry: strut.getRegistry(),
    job: "j1",
    actor: "ann",
    principal: "ann",
  });
  const gated = (c: StepContext) =>
    buildRegistryTools(["package/install"], strut.getRegistry(), c, (d: unknown) => d, { approve: new Set(["package/install"]), session: "s1" })["package_install"] as Tool;
  const record = async (id: string): Promise<Proposal> => (await (strut.services as { proposals: { get(id: string): Promise<Proposal | null> } }).proposals.get(id))!;
  const decide = async (id: string, action: "accept" | "reject") => {
    const res = await strut.app.request(`/proposals/${id}/decide`, json({ action }));
    const body = (await res.json()) as Proposal & { error?: string };
    assert.equal(res.status, 200, JSON.stringify(body));
    return body;
  };
  const door = () => (strut.services as { packages: { install(ref: string, o: { proposal: string }): Promise<unknown> } }).packages;

  it("refuses to run as anything but an accepted proposal", async () => {
    const def = strut.getRegistry()["package/install"]!;
    await assert.rejects(def.run({ package: "acme/linear" }, ctx()), /runs only as a proposal a person accepted/);
    // The door behind it opens to no forged or pending record.
    await assert.rejects(door().install("acme/linear", { proposal: "nope" }), /package_install_needs_person/);
    assert.deepEqual((await (await strut.app.request("/packages", { headers: auth })).json()) as unknown, { packages: [] }, "nothing installed");
  });

  it("an agent's call is a proposal whose card reads the package off the index; the person's accept installs it, and the door closes behind it", async () => {
    const events: RunEvent[] = [];
    const out = (await gated(ctx(events)).execute({ package: "acme/linear", rationale: "You asked for Linear issues on the board." }, { strutToolPath: "orchestrator/turn/001-package_install" })) as Record<string, unknown>;
    assert.equal(out["status"], "pending");
    assert.equal(out["title"], "Install the package acme/linear");
    const id = out["proposal"] as string;
    const rec = await record(id);
    assert.equal(rec.step, "package/install");
    assert.deepEqual(rec.input, { package: "acme/linear" });
    assert.equal(rec.rationale, "You asked for Linear issues on the board.");
    assert.equal(rec.approver, "admin", "only an admin accepts an install");
    // §8's ask, read off the index's page, under the card's Details: who, what it brings, what it can, what it needs.
    const field = (label: string) => rec.card!.fields.find((f) => f.label === label)?.value;
    assert.equal(field("Version"), "1.4.0 (MIT)");
    assert.match(field("Publisher")!, /^acme — key [a-z0-9]{8}…[a-z0-9]{6}, listed by the index idx$/);
    assert.equal(field("Brings"), "1 workflow, 1 step — TypeScript that runs inside this strut server");
    assert.match(field("Can")!, /^spend \(a model is called\); run code/);
    assert.equal(field("Needs"), "the secret LINEAR_API_KEY");
    assert.match(field("Checked")!, /^Read off the index's copy, unsigned \(digest [0-9a-f]{12}\)\. The install checks every file against the publisher's own signed catalog/);
    assert.ok(rec.card!.fields.every((f) => !f.danger), "nothing on an install's card is an error");
    assert.deepEqual((await (await strut.app.request("/packages", { headers: auth })).json()) as unknown, { packages: [] }, "nothing installed before the yes");
    await assert.rejects(door().install("acme/linear", { proposal: id }), /package_install_needs_person: .*is pending/, "pending is not accepted");

    // The person says yes: the apply runs the install as the decider, through the door.
    const applied = await decide(id, "accept");
    assert.equal(applied.status, "applied", JSON.stringify(applied.result));
    const result = applied.result!.output as { package: string; digest: string; missing: { secrets: string[] } };
    assert.equal(result.package, "acme/linear");
    assert.deepEqual(result.missing.secrets, ["LINEAR_API_KEY"]);
    const installed = (await (await strut.app.request("/packages", { headers: auth })).json()) as { packages: Array<{ package: string; version?: string; door?: string }> };
    assert.deepEqual(installed.packages.map((p) => [p.package, p.version, p.door]), [["acme/linear", "1.4.0", "install"]]);
    const sync = await strut.app.request("/workflows/acme%2Flinear%2Fsync", { headers: auth });
    assert.equal(sync.status, 200);
    const [v1] = Object.values(((await sync.json()) as WorkflowMetadata).versions);
    assert.deepEqual([v1?.source, v1?.job, v1?.runId], ["install", "j1", "r1"], "the job and the run that proposed it");
    // The record is spent: the door opens to it no more.
    await assert.rejects(door().install("acme/linear", { proposal: id }), /package_install_needs_person: .*is applied/);
    // The session is told on its next turn, as for any proposal.
    assert.equal((await record(id)).reportedAt, undefined);
  });

  it("an admin's decision (plans/member-rights.md): a member's page proposes nothing; a person token's accept is refused and installs nothing", async () => {
    // A turn strut's own app launched for a viewer who is not an admin.
    await assert.rejects(
      gated({ ...ctx(), app: { name: "strut/jamie", version: "v1", firstParty: true } }).execute({ package: "acme/linear" }, { strutToolPath: "orchestrator/turn/010-package_install" }),
      /admin_required: package\/install is an admin's decision on this strut server/,
    );
    assert.deepEqual(await (strut.services as { proposals: { list(): Promise<unknown[]> } }).proposals.list(), []);
    // A proposal made where nothing said who the person is: the person's own token cannot accept it.
    const out = (await gated(ctx()).execute({ package: "acme/linear" }, { strutToolPath: "orchestrator/turn/011-package_install" })) as Record<string, unknown>;
    const id = out["proposal"] as string;
    const asPerson = await strut.app.request(`/proposals/${id}/decide`, {
      method: "POST",
      headers: { authorization: `Bearer ${personToken("ann")!.token}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "accept" }),
    });
    assert.equal(asPerson.status, 403);
    assert.match(((await asPerson.json()) as { error: string }).error, /^admin_required: only an admin of this strut server accepts "Install the package acme\/linear" \(package\/install\)/);
    assert.equal((await record(id)).status, "pending");
    await assert.rejects(door().install("acme/linear", { proposal: id }), /package_install_needs_person: .*is pending/);
    assert.deepEqual((await (await strut.app.request("/packages", { headers: auth })).json()) as unknown, { packages: [] }, "nothing installed");
  });

  it("a package no followed index lists, or a ref that is not a name or a pk: ref, is proposed honestly and fails at the apply, never silently", async () => {
    const notListed = (await gated(ctx()).execute({ package: "acme/notion" }, { strutToolPath: "orchestrator/turn/002-package_install" })) as Record<string, unknown>;
    const rec = await record(notListed["proposal"] as string);
    assert.equal(rec.summary, "Not listed by an index this server follows: what it holds is not known before the install.");
    const failed = await decide(rec.id, "accept");
    assert.equal(failed.status, "failed");
    assert.match(failed.result!.error!, /package_not_listed|package_not_published/);

    const file = (await gated(ctx()).execute({ package: "file:/somewhere/on/the/server" }, { strutToolPath: "orchestrator/turn/003-package_install" })) as Record<string, unknown>;
    const refused = await decide(file["proposal"] as string, "accept");
    assert.equal(refused.status, "failed");
    assert.match(refused.result!.error!, /package_source_invalid: .*neither a name .*nor a pk:/);

    // A rejection runs nothing.
    const again = (await gated(ctx()).execute({ package: "acme/linear" }, { strutToolPath: "orchestrator/turn/004-package_install" })) as Record<string, unknown>;
    assert.equal((await decide(again["proposal"] as string, "reject")).status, "rejected");
    assert.deepEqual((await (await strut.app.request("/packages", { headers: auth })).json()) as unknown, { packages: [] });
  });
});

describe("package/install's card — the job agent's tools", () => {
  it("lists the steps the package gives the job agent, and which ask first", async () => {
    const def = (await import("./install.js")).default;
    const hit = {
      package: "stadeum/pods",
      publisher: "stadeum",
      key: "k".repeat(52),
      index: "idx",
      version: "0.1.0",
      digest: `sha256:${"a".repeat(64)}`,
      detail: { apps: [], workflows: 0, steps: 2, concepts: 1, secrets: ["PODS_TOKEN"], job: { tools: ["claim", "workspace"], approve: ["workspace"] }, can: { spends: false, acts: true, code: true }, readme: false },
    };
    const card = await def.describe!({ package: "stadeum/pods" }, { services: { packages: { search: async () => ({ packages: [hit], peers: [] }) } } } as unknown as StepContext);
    assert.deepEqual(card.fields!.find((f) => f.label === "Job agent's tools")?.value, "2 steps: claim, workspace (workspace asks you first)");
  });

  it("names strut's own steps as strut's, with whether they act", async () => {
    const def = (await import("./install.js")).default;
    const job = { tools: ["git/push", "graph/graph-get", "repositories"], approve: ["git/push"], strut: [{ name: "git/push", effect: "write" }, { name: "graph/graph-get", effect: "read" }] };
    const hit = {
      package: "stadeum/code",
      publisher: "stadeum",
      key: "k".repeat(52),
      index: "idx",
      version: "0.3.0",
      digest: `sha256:${"b".repeat(64)}`,
      detail: { apps: [], workflows: 0, steps: 1, concepts: 1, secrets: [], job, can: { spends: false, acts: true, code: true }, readme: false },
    };
    const card = await def.describe!({ package: "stadeum/code" }, { services: { packages: { search: async () => ({ packages: [hit], peers: [] }) } } } as unknown as StepContext);
    const tools = "3 steps: strut's git/push (acts), strut's graph/graph-get (reads), repositories (git/push asks you first)";
    assert.equal(card.fields!.find((f) => f.label === "Job agent's tools")?.value, tools);
  });

  it("says when the package records what people earn here (requires.pay)", async () => {
    const def = (await import("./install.js")).default;
    const hit = (pay: boolean) => ({
      package: "acme/work",
      publisher: "acme",
      key: "k".repeat(52),
      index: "idx",
      version: "0.1.0",
      digest: `sha256:${"c".repeat(64)}`,
      ...(pay ? { requires: { pay: true } } : {}),
    });
    const cardOf = async (pay: boolean) => def.describe!({ package: "acme/work" }, { services: { packages: { search: async () => ({ packages: [hit(pay)], peers: [] }) } } } as unknown as StepContext);
    const paying = await cardOf(true);
    assert.deepEqual(paying.fields!.find((f) => f.label === "Pays people"), { label: "Pays people", value: "yes: it records what people earn here, paid from this server's wallet or a customer's account" });
    const plain = await cardOf(false);
    assert.equal(plain.fields!.find((f) => f.label === "Pays people"), undefined);
  });

  it("says when the package invites people here (requires.invites)", async () => {
    const def = (await import("./install.js")).default;
    const hit = (invites: boolean) => ({
      package: "acme/work",
      publisher: "acme",
      key: "k".repeat(52),
      index: "idx",
      version: "0.1.0",
      digest: `sha256:${"c".repeat(64)}`,
      ...(invites ? { requires: { invites: true } } : {}),
    });
    const cardOf = async (invites: boolean) => def.describe!({ package: "acme/work" }, { services: { packages: { search: async () => ({ packages: [hit(invites)], peers: [] }) } } } as unknown as StepContext);
    const inviting = await cardOf(true);
    assert.deepEqual(inviting.fields!.find((f) => f.label === "Invites people"), { label: "Invites people", value: "yes: a Peel invite with starting sats from this server's wallet" });
    const plain = await cardOf(false);
    assert.equal(plain.fields!.find((f) => f.label === "Invites people"), undefined);
  });
});
