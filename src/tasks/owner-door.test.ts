// An owner's door on a real server (plans/task-owners.md, part 2): an app
// page signed in as one of an owner's members calls the `owner/*` steps,
// through the public door (a visitor) or `/mcp` (a member's session, as a
// host like Stadeum signs a person in); strut answers for that owner alone,
// and nobody else's. The staff's `/tasks/owners` routes open the accounts and
// name the members.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut } from "../createStrut.js";
import { appIdentity } from "../auth.js";
import { WorkspaceManager } from "../workspace.js";
import { kitForTests } from "../test-util/app-kit.js";
import { keySignIn, publicAppToken, setEnv, stepCall } from "../test-util/public-door.js";
import { createRegistry } from "../steps/registry.js";

const KEY = "owner-door-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const LABEL = { type: "object", properties: { label: { type: "string" } }, required: ["label"] };
const ASK = `name: ask
steps:
  - id: label
    type: human
    config:
      task: acme/label
`;
const ASK_BETA = ASK.replace("name: ask", "name: ask-beta").replace("acme/label", "beta/label");

describe("an owner's door on a server (plans/task-owners.md)", () => {
  let root: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let identity: string;
  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://owners.test${path}`, init);
  const staff = async (method: string, path: string, body?: unknown) => {
    const res = await req(path, { method, headers: auth, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${await res.clone().text()}`);
    return (await res.json()) as Record<string, any>;
  };
  const call = (token: string, type: string, config: Record<string, unknown> = {}) => stepCall(req, "/public/mcp", type, config, { authorization: `Bearer ${token}` }, identity);

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY });
    const kit = await kitForTests();
    root = await mkdtemp(join(tmpdir(), "strut-owner-door-"));
    const workspace = new WorkspaceManager(join(root, "ws"));
    strut = await createStrut({
      workspace, kit, registry: await createRegistry([]),
      scheduler: false, serveUi: false, autoResume: false, wakeDelayMs: 0,
      payments: { rate: async () => ({ usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" }) },
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
    });
    await workspace.publishWorkflowByContent("ask", ASK);
    await workspace.publishWorkflowByContent("ask-beta", ASK_BETA);
    const dir = join(root, "apps", "customer");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), `title: customer\ngrants:\n  steps: ["owner/*"]\n  workflows: [ask, ask-beta]\n`);
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>customer</p>; }\n");
    const r = await strut.apps.publish(dir, "customer", { surface: "person" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    const view = await req("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "customer" }], visitors: { signIn: ["key"] } }) });
    assert.equal(view.status, 200, await view.clone().text());
    identity = await publicAppToken(req, "customer");
    for (const owner of ["acme", "beta"]) {
      await staff("PUT", `/tasks/owners/${owner}`);
      await staff("POST", `/tasks/owners/${owner}/credit`, { kind: "deposit", sats: 1000, key: "seed" });
      await staff("PUT", `/tasks/types/${encodeURIComponent(`${owner}/label`)}`, { app: "strut/tasks", answer: LABEL, open: false, paySats: 10, owner });
    }
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    restoreEnv?.();
  });

  it("a member's page reads its owner's types and money, and nothing of another owner's", async () => {
    const member = await keySignIn(req);
    assert.match((await call(member.token, "owner/types", { owner: "acme" })).error ?? "", /you do not act for acme/);
    await staff("PUT", `/tasks/owners/acme/members/${encodeURIComponent(member.actor)}`, { role: "admin" });
    assert.deepEqual((await staff("GET", "/tasks/owners/acme/members")).members.map((m: { actor: string }) => m.actor), [member.actor]);

    const mine = await call(member.token, "owner/mine");
    assert.deepEqual(mine.result?.owners.map((o: { owner: { owner: string }; role: string }) => [o.owner.owner, o.role]), [["acme", "admin"]]);
    const types = await call(member.token, "owner/types", { owner: "acme" });
    assert.deepEqual(types.result?.types.map((t: { name: string }) => t.name), ["acme/label"]);
    assert.equal((await call(member.token, "owner/account", { owner: "acme" })).result?.owner.freeMsat, 1_000_000);
    for (const type of ["owner/types", "owner/account", "owner/tasks", "owner/report", "owner/workers", "owner/members"]) {
      assert.match((await call(member.token, type, { owner: "beta" })).error ?? "", /you do not act for beta/, type);
    }
    const saved = await call(member.token, "owner/save-type", { owner: "acme", name: "sort", app: "strut/tasks", answer: LABEL, open: false, paySats: 5 });
    assert.equal(saved.result?.type.name, "acme/sort");
    assert.equal(saved.result?.type.owner, "acme");
    assert.match((await call(member.token, "owner/save-type", { owner: "acme", name: "x", app: "strut/tasks", answer: LABEL, starter: true })).error ?? "", /starter|Unrecognized|invalid/i);
  });

  it("an admin's run makes an owner's task, and sets its pay aside from the owner's account", async () => {
    const outsider = await req("/workflows/ask/run", { method: "POST", headers: auth, body: JSON.stringify({ input: {} }) });
    assert.equal(outsider.status, 202, "the key's run is an admin's");
    const runId = ((await outsider.json()) as { runId: string }).runId;
    for (let i = 0; i < 400; i++) {
      if ((await strut.tasks.capability.list({ runId })).length) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal((await strut.tasks.capability.list({ runId })).length, 1, "an admin's run made it");
    assert.equal((await staff("GET", "/tasks/owners/acme")).owner.heldMsat, 10_000, "and set its pay aside from acme");
  });

  it("a member's page (a host's ticket, role member, on /mcp) reads its owner's alone, and its runs make its owner's tasks and never another owner's", async () => {
    // Signed in as a host signs a person in: a ticket naming the role, traded for the session cookie.
    const minted = await req("/auth/ticket", { method: "POST", headers: auth, body: JSON.stringify({ actor: "cara-1", role: "member" }) });
    assert.equal(minted.status, 200, await minted.clone().text());
    const { ticket } = (await minted.json()) as { ticket: string };
    const traded = await req("/auth/session", { method: "POST", headers: { "content-type": "application/json", "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
    assert.equal(traded.status, 200, await traded.clone().text());
    assert.equal(((await traded.json()) as { role?: string }).role, "member");
    const member = { cookie: traded.headers.get("set-cookie")!.split(";")[0]!, "x-strut-ui": "1" };
    const page = appIdentity("customer", identity.match(/^app:customer@(v\d+)\./)![1]!);
    const mcp = (type: string, config: Record<string, unknown> = {}) => stepCall(req, "/mcp", type, config, member, page);

    assert.match((await mcp("owner/account", { owner: "beta" })).error ?? "", /you do not act for beta/, "nobody's member yet");
    await staff("PUT", "/tasks/owners/beta/members/cara-1", { role: "member" });

    const mine = await mcp("owner/mine");
    assert.deepEqual(mine.result?.owners.map((o: { owner: { owner: string }; role: string }) => [o.owner.owner, o.role]), [["beta", "member"]]);
    assert.equal((await mcp("owner/account", { owner: "beta" })).result?.owner.freeMsat, 1_000_000);
    assert.deepEqual((await mcp("owner/types", { owner: "beta" })).result?.types.map((t: { name: string }) => t.name), ["beta/label"]);
    for (const type of ["owner/types", "owner/account", "owner/tasks", "owner/report", "owner/workers", "owner/members"]) {
      assert.match((await mcp(type, { owner: "acme" })).error ?? "", /you do not act for acme/, type);
    }
    assert.match((await mcp("owner/set-member", { owner: "beta", actor: "dan-1", role: "member" })).error ?? "", /only beta's admins/, "a member, not an admin, of beta");

    // The page's runs are the member's: they make beta's tasks, from beta's account, and never acme's.
    const launched = async (workflow: string) => {
      const out = await mcp("run/launch", { workflow });
      assert.ok(out.result?.runId, `${workflow}: ${JSON.stringify(out)}`);
      return out.result!.runId as string;
    };
    const ended = async (workflow: string, runId: string, made: boolean) => {
      for (let i = 0; i < 400; i++) {
        if (made && (await strut.tasks.capability.list({ runId })).length) return undefined;
        const s = await strut.store.getRunSummary(workflow, runId);
        if (!made && s?.status === "error") return s;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`${workflow} ${runId}: ${made ? "no task made" : "did not fail"}`);
    };
    const own = await launched("ask-beta");
    await ended("ask-beta", own, true);
    assert.equal((await strut.tasks.capability.list({ runId: own }))[0]?.type, "beta/label");
    assert.equal((await mcp("owner/account", { owner: "beta" })).result?.owner.heldMsat, 10_000, "set aside from beta");
    assert.equal((await mcp("owner/tasks", { owner: "beta" })).result?.tasks.length, 1, "and the member reads it");

    const heldAcme = (await staff("GET", "/tasks/owners/acme")).owner.heldMsat;
    const foreign = await launched("ask");
    const failed = await ended("ask", foreign, false);
    assert.match(failed?.error?.message ?? "", /acme's: only a run of one of its members, or an admin's/);
    assert.equal((await strut.tasks.capability.list({ runId: foreign })).length, 0, "no task of acme's made");
    assert.equal((await staff("GET", "/tasks/owners/acme")).owner.heldMsat, heldAcme, "and nothing set aside from acme");
  });
});
