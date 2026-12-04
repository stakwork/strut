// An owner's door on a real server (plans/task-owners.md, part 2): an app
// page signed in as one of an owner's members calls the `owner/*` steps
// through the public door; strut answers for that owner alone, and nobody
// else's. The staff's `/tasks/owners` routes open the accounts and name the
// members.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut } from "../createStrut.js";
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
    const dir = join(root, "apps", "customer");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), `title: customer\ngrants:\n  steps: ["owner/*"]\n`);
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
});
