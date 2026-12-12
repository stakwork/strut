// CUSTOMERS on a real server (plans/task-owners.md): a customer is a Stadeum
// MEMBER — a ticket with role member, traded for a session — whose account an
// admin opened under the member's own id. From an app page on `/mcp`, the
// customer lists and reports their own task types alone and reads their own
// account, and the workflows they launch make tasks of their own types, paid
// from that account, never another customer's nor the house's. A member who
// is no customer sees every type, as before.

import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut } from "../createStrut.js";
import { appIdentity } from "../auth.js";
import { WorkspaceManager } from "../workspace.js";
import { kitForTests } from "../test-util/app-kit.js";
import { setEnv, stepCall } from "../test-util/public-door.js";
import { createRegistry } from "../steps/registry.js";
import { FakeWallet } from "../payments/fake-wallet.js";
import { lightningCapability } from "../payments/lightning.js";

const KEY = "customer-door-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const LABEL = { type: "object", properties: { label: { type: "string" } }, required: ["label"] };
// Members' ids as Stadeum makes them: `<email name>-<cuid>`.
const ADA = "ada-cm4x7k2q90000abcdefghij";
const BO = "bo-cm4x7k2q90001klmnopqrst";
const SAM = "sam-cm4x7k2q90002uvwxyzabc";
const ask = (name: string, type: string) => `name: ${name}\nsteps:\n  - id: label\n    type: human\n    config:\n      task: ${type}\n`;

describe("customers on a server: a member's own budget and task types (plans/task-owners.md)", () => {
  let root: string;
  let restoreEnv: () => void;
  let strut: Awaited<ReturnType<typeof createStrut>>;
  let page: string;
  const wallet = new FakeWallet();
  const req = (path: string, init: RequestInit = {}) => strut.app.request(`http://customers.test${path}`, init);
  const staff = async (method: string, path: string, body?: unknown) => {
    const res = await req(path, { method, headers: auth, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    assert.ok(res.ok, `${method} ${path}: ${res.status} ${await res.clone().text()}`);
    return (await res.json()) as Record<string, any>;
  };
  /** A member signed in as Stadeum signs one in: their page's step calls. */
  const member = async (actor: string) => {
    const minted = await req("/auth/ticket", { method: "POST", headers: auth, body: JSON.stringify({ actor, role: "member" }) });
    assert.equal(minted.status, 200, await minted.clone().text());
    const { ticket } = (await minted.json()) as { ticket: string };
    const traded = await req("/auth/session", { method: "POST", headers: { "content-type": "application/json", "x-strut-ui": "1" }, body: JSON.stringify({ ticket }) });
    assert.equal(traded.status, 200, await traded.clone().text());
    assert.equal(((await traded.json()) as { role?: string }).role, "member");
    const headers = { cookie: traded.headers.get("set-cookie")!.split(";")[0]!, "x-strut-ui": "1" };
    return (type: string, config: Record<string, unknown> = {}) => stepCall(req, "/mcp", type, config, headers, page);
  };
  /** Until the run asked its task (its id), or failed (its error). */
  const outcome = async (workflow: string, runId: string): Promise<{ task?: string; error?: string }> => {
    for (let i = 0; i < 400; i++) {
      const [task] = await strut.tasks.capability.list({ runId });
      if (task) return { task: task.type };
      const s = await strut.store.getRunSummary(workflow, runId);
      if (s?.status === "error") return { error: s.error?.message ?? "" };
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`${workflow} ${runId}: neither asked nor failed`);
  };
  const held = async (owner: string) => (await staff("GET", `/tasks/owners/${owner}`)).owner.heldMsat as number;

  before(async () => {
    restoreEnv = setEnv({ STRUT_API_KEY: KEY });
    const kit = await kitForTests();
    root = await mkdtemp(join(tmpdir(), "strut-customer-door-"));
    const workspace = new WorkspaceManager(join(root, "ws"));
    strut = await createStrut({
      workspace, kit, registry: await createRegistry([]),
      scheduler: false, serveUi: false, autoResume: false, wakeDelayMs: 0,
      payments: { rate: async () => ({ usdPerBtc: 100_000, at: new Date().toISOString(), source: "test" }) },
      views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false,
      services: { lightning: lightningCapability(wallet) } as never,
    });
    for (const [name, type] of [["ask-ada", "ada-label"], ["ask-bo", "bo-label"], ["ask-house", "house-label"]] as const) await workspace.publishWorkflowByContent(name, ask(name, type));
    const dir = join(root, "apps", "customer");
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "app.yaml"), `title: customer\ngrants:\n  steps: ["task/types", "task/report", "task/account", "task/deposit", "task/deposit-read"]\n  workflows: [ask-ada, ask-bo, ask-house]\n`);
    await writeFile(join(dir, "src", "App.tsx"), "export default function App() { return <p>customer</p>; }\n");
    const r = await strut.apps.publish(dir, "customer", { surface: "person" });
    assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
    page = appIdentity("customer", r.version);
    // An admin makes two members customers: an account under each one's own id.
    for (const customer of [ADA, BO]) {
      await staff("PUT", `/tasks/owners/${customer}`);
      await staff("POST", `/tasks/owners/${customer}/credit`, { kind: "deposit", sats: 1000, key: "seed" });
    }
    await staff("PUT", "/tasks/types/ada-label", { app: "strut/tasks", answer: LABEL, open: false, paySats: 10, owner: ADA });
    await staff("PUT", "/tasks/types/bo-label", { app: "strut/tasks", answer: LABEL, open: false, paySats: 10, owner: BO });
    await staff("PUT", "/tasks/types/house-label", { app: "strut/tasks", answer: LABEL, open: false, paySats: 10 });
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    restoreEnv?.();
  });

  it("a customer's page lists, reports and reads their own alone; a member who is no customer sees every type", async () => {
    const ada = await member(ADA);
    const names = async (call: Awaited<ReturnType<typeof member>>) => ((await call("task/types")).result?.types as Array<{ name: string }>).map((t) => t.name).sort();
    assert.deepEqual(await names(ada), ["ada-label"]);
    assert.deepEqual(await names(await member(BO)), ["bo-label"]);
    assert.deepEqual(await names(await member(SAM)), ["ada-label", "bo-label", "house-label"]);
    assert.deepEqual(((await ada("task/report")).result?.types as Array<{ type: string }>).map((t) => t.type), ["ada-label"]);
    assert.deepEqual((await ada("task/report", { type: "bo-label" })).result?.types, []);

    const account = (await ada("task/account")).result as { owner: { owner: string; freeMsat: number; types: string[] } };
    assert.equal(account.owner.owner, ADA);
    assert.equal(account.owner.freeMsat, 1_000_000);
    assert.deepEqual(account.owner.types, ["ada-label"]);
    assert.match((await (await member(SAM))("task/account")).error ?? "", /not_a_customer/);
  });

  it("a customer adds sats to their own account by a Lightning invoice, and nobody else makes or reads one for them", async () => {
    const ada = await member(ADA);
    const paid = async (owner: string) => (await staff("GET", `/tasks/owners/${owner}`)).owner.paidMsat as number;
    const [adaBefore, boBefore] = [await paid(ADA), await paid(BO)];
    const invoices = () => wallet.calls.filter((c) => c.method === "makeInvoice").length;

    const asked = (await ada("task/deposit", { sats: 500 })).result as { paymentHash: string; invoice: string; sats: number; expires: string };
    assert.deepEqual(Object.keys(asked).sort(), ["expires", "invoice", "paymentHash", "sats"]);
    assert.equal(asked.sats, 500);
    assert.ok(asked.invoice);
    assert.match((wallet.calls.filter((c) => c.method === "makeInvoice").at(-1)!.arg as { description: string }).description, new RegExp(`${ADA}$`));
    assert.deepEqual((await ada("task/deposit-read", { paymentHash: asked.paymentHash })).result, { status: "pending", sats: 500 });
    // Another customer, or a member who is none, reads nothing of it.
    assert.match((await (await member(BO))("task/deposit-read", { paymentHash: asked.paymentHash })).error ?? "", /not_found/);
    assert.match((await (await member(SAM))("task/deposit-read", { paymentHash: asked.paymentHash })).error ?? "", /not_a_customer/);

    wallet.settle(asked.paymentHash);
    assert.deepEqual((await ada("task/deposit-read", { paymentHash: asked.paymentHash })).result, { status: "paid", sats: 500 });
    assert.deepEqual((await ada("task/deposit-read", { paymentHash: asked.paymentHash })).result, { status: "paid", sats: 500 }, "read again");
    assert.equal(await paid(ADA), adaBefore + 500_000, "credited once, to Ada");

    // The invoice is the caller's own: naming another account credits it nothing.
    const other = (await ada("task/deposit", { sats: 7, owner: BO })).result as { paymentHash: string };
    wallet.settle(other.paymentHash);
    await ada("task/deposit-read", { paymentHash: other.paymentHash });
    assert.equal(await paid(BO), boBefore, "nothing to Bo's");
    assert.equal(await paid(ADA), adaBefore + 507_000);
    // A member who is no customer makes no invoice.
    const made = invoices();
    assert.match((await (await member(SAM))("task/deposit", { sats: 100 })).error ?? "", /not_a_customer/);
    assert.equal(invoices(), made);
  });

  it("a customer's runs make their own type's tasks from their account, and never another customer's or the house's", async () => {
    const ada = await member(ADA);
    const launch = async (workflow: string) => {
      const out = await ada("run/launch", { workflow });
      assert.ok(out.result?.runId, `${workflow}: ${JSON.stringify(out)}`);
      return outcome(workflow, out.result!.runId as string);
    };
    assert.deepEqual(await launch("ask-ada"), { task: "ada-label" });
    assert.equal(await held(ADA), 10_000, "set aside from Ada's account");
    assert.match((await launch("ask-bo")).error ?? "", /is a customer's: only their own runs, or an admin's/);
    assert.equal(await held(BO), 0, "nothing set aside from Bo's");
    assert.match((await launch("ask-house")).error ?? "", /not yours: a customer's runs make tasks of their own task types only/);

    // A member who is no customer asks the house's types as before, and no customer's.
    const sam = await member(SAM);
    const samLaunch = async (workflow: string) => outcome(workflow, (await sam("run/launch", { workflow })).result!.runId as string);
    assert.deepEqual(await samLaunch("ask-house"), { task: "house-label" });
    assert.match((await samLaunch("ask-bo")).error ?? "", /is a customer's/);

    // An admin's run (the key) asks any customer's, from that customer's account.
    const res = await req("/workflows/ask-bo/run", { method: "POST", headers: auth, body: JSON.stringify({ input: {} }) });
    assert.equal(res.status, 202);
    assert.deepEqual(await outcome("ask-bo", ((await res.json()) as { runId: string }).runId), { task: "bo-label" });
    assert.equal(await held(BO), 10_000);
  });
});
