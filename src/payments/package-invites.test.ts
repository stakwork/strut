/**
 * THE INVITE DOOR (src/payments/package-invites.ts): a package that holds
 * `requires.invites` invites people to its own pages and learns who came in
 * by which invite; strut never hears what an invite is for.
 *
 * First the door over the invites (src/payments/invites.ts) and a stand-in
 * Sphinx daemon: who may make, list and cancel; a Sphinx invite's link and
 * token; one person per invite, its unused sats back; a web invite's person;
 * each package's invites its own. Then the grant on a real strut: only the
 * steps of a package whose `strut.yaml` says `requires.invites: true` hold
 * `ctx.services.invites`.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { inviteOf } from "../auth.js";
import { TASKS_APP } from "../apps/tasks-seed.js";
import { flow, step } from "../core.js";
import { createStrut, type Strut } from "../createStrut.js";
import { readPackage } from "../packages/format.js";
import type { InstallResult } from "../packages/install.js";
import type { InstalledPackage } from "../packages/installed.js";
import { publicAppLinks } from "../public-routes.js";
import { MemoryRunStore } from "../store.js";
import { setEnv } from "../test-util/public-door.js";
import { WorkspaceManager } from "../workspace.js";
import { createInvites, InviteError, memoryInviteNotes } from "./invites.js";
import { LightningError } from "./lightning.js";
import { invitesDoor } from "./package-invites.js";
import type { Payer, WalletInvite } from "./payer.js";

const BASE = "https://s.example";
const WORK = "acme/work";
const OTHER = "acme/other";

/** A payer with the daemon's three invite calls, kept in memory. */
function daemon() {
  const made: WalletInvite[] = [];
  const payer: Payer = {
    provider: "sphinx",
    id: "sphinx:test",
    capsFee: true,
    minFeeMsat: () => 0,
    pay: async () => assert.fail("no pay"),
    status: async () => assert.fail("no status"),
    invite: async ({ sats }) => {
      const inv: WalletInvite = { code: String(made.length).padStart(64, "0"), link: `sphinx.chat://?action=i&d=AAAA&c=${made.length}`, sats, status: "ready", createdAt: new Date(Date.UTC(2026, 11, 10, 0, made.length)).toISOString() };
      made.push(inv);
      return inv;
    },
    invites: async () => made,
    cancelInvite: async ({ code }) => {
      const inv = made.find((i) => i.code === code);
      if (!inv) throw new LightningError("wallet_refused", `no invite ${code}`, "not_found");
      if (inv.status !== "ready") throw new LightningError("wallet_refused", "not_cancellable", "not_cancellable");
      inv.status = "cancelled";
      return { code, status: inv.status };
    },
  };
  return { payer, made };
}

const refused = (code: string) => (err: unknown) => err instanceof InviteError && err.code === code;

/** The token a Sphinx invite's link carries to the page it opens. */
function tokenOf(link: string, app: string): string {
  const a = decodeURIComponent(link.slice(link.indexOf("&a=") + 3));
  const share = publicAppLinks(BASE, app).link;
  assert.ok(a.startsWith(`${share}&input=`), a);
  const token = new URLSearchParams(decodeURIComponent(a.slice(`${share}&input=`.length))).get("invite");
  assert.ok(token, a);
  return token;
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(ok());
};

describe("the invite door", () => {
  let restoreEnv: () => void;
  before(() => {
    restoreEnv = setEnv({ STRUT_API_KEY: "package-invites-unit" });
  });
  after(() => restoreEnv?.());

  const setup = (online = [`${WORK}/tasks`, `${OTHER}/tasks`, TASKS_APP, "court"]) => {
    const { payer, made } = daemon();
    const invites = createInvites({ payer: async () => payer, inviteSats: async () => 100, publicApps: async () => online, typeApp: async () => TASKS_APP, notes: memoryInviteNotes() });
    const door = invitesDoor({ invites: () => invites, base: () => BASE });
    const admin = (pkg: string) => door(pkg, { actor: "staff-1", app: { name: `${pkg}/desk`, admin: true } });
    const person = (pkg: string, actor: string) => door(pkg, { actor, app: { name: `${pkg}/tasks` } });
    return { invites, door, admin, person, made };
  };

  it("makes, lists and cancels on an admin's call from the package's own page alone", async () => {
    const { door, admin, made } = setup();
    const app = `${WORK}/tasks`;
    await assert.rejects(door(WORK, { actor: "ada", app: { name: `${WORK}/tasks` } }).create({ app }), refused("forbidden"), "a person's page");
    await assert.rejects(door(WORK, { actor: "staff-1", app: { name: `${OTHER}/desk`, admin: true } }).create({ app }), refused("forbidden"), "another package's page");
    await assert.rejects(door(WORK, { actor: "staff-1", app: { name: `${WORK}/desk`, admin: true }, agentTool: true }).list(), refused("forbidden"), "an agent's tool");
    await assert.rejects(door(WORK, { actor: "staff-1" }).cancel("x"), refused("forbidden"), "a run with no page");
    await assert.rejects(admin(WORK).create({ app: "" }), refused("bad_request"), "no app");
    await assert.rejects(admin(WORK).create({ app: `${WORK}/drafts` }), refused("no_worker_app"), "an app nobody put online");
    await assert.rejects(admin(WORK).create({ app, name: "Ada" }), refused("bad_request"), "a name is a web invite's");
    assert.equal(made.length, 0, "nothing refused reached the wallet");
  });

  it("a Peel invite opens the package's app, with a token that names no work; each package lists its own", async () => {
    const { invites, admin } = setup();
    const app = `${WORK}/tasks`;
    const a = await admin(WORK).create({ app, sats: 500, label: "Class A", note: "for the night shift" });
    assert.equal(a.sats, 500);
    assert.equal(a.app, app);
    assert.equal(a.note, "for the night shift");
    assert.equal(a.label, "Class A");
    assert.equal(a.by, "staff-1");
    assert.ok(a.link?.startsWith(`${BASE}/public/join#action=i&d=AAAA&c=0&a=`), a.link);
    assert.deepEqual(inviteOf(tokenOf(a.link!, app)), { code: a.code, app, types: [] }, "strut's task store gives nothing by it");
    assert.ok(a.qrSvg?.startsWith("<svg"), "a QR to scan");
    assert.ok(a.shortLink?.startsWith(`${BASE}/public/i/`));
    assert.equal("type" in a || "types" in a, false);

    const b = await admin(OTHER).create({ app: `${OTHER}/tasks` });
    assert.deepEqual((await admin(WORK).list()).invites.map((i) => i.code), [a.code]);
    assert.deepEqual((await admin(OTHER).list()).invites.map((i) => i.code), [b.code]);
    // Staff's own list (strut's Workers page) has every invite on the server.
    assert.deepEqual((await invites.list({ base: BASE })).invites.map((i) => i.code).sort(), [a.code, b.code].sort());
    // Any page in the public view that calls its steps: the court's own app, say.
    const court = await admin(WORK).create({ app: "court", peel: false });
    assert.equal(court.app, "court");
    // Its short link opens the join page while nobody took it.
    assert.deepEqual(await invites.resolveShort(a.shortLink!.split("/public/i/")[1]!, BASE), { status: "active", link: a.link });
  });

  it("the first person in by a Peel invite takes it, for good, and its unused sats come back", async () => {
    const { admin, person, made, invites } = setup();
    const app = `${WORK}/tasks`;
    const a = await admin(WORK).create({ app });
    const token = tokenOf(a.link!, app);

    const ada = await person(WORK, "ada").take({ token });
    assert.equal(ada.invites.length, 1);
    assert.equal(ada.invites[0]!.code, a.code);
    assert.equal(ada.invites[0]!.app, app);
    assert.ok(ada.invites[0]!.takenAt);
    // Someone who had Peel already: the daemon still held it ready, so it is cancelled and its sats come back.
    await until(() => made[0]!.status === "cancelled");

    assert.deepEqual((await person(WORK, "bob").take({ token })).invites, [], "nobody after them");
    assert.deepEqual((await person(WORK, "ada").take()).invites.map((i) => i.code), [a.code], "theirs with no token in hand");
    assert.deepEqual((await person(WORK, "ada").take({ token })).invites.map((i) => i.code), [a.code], "and again with it");

    const listed = (await admin(WORK).list()).invites[0]!;
    assert.equal(listed.status, "used");
    assert.equal(listed.takenBy, "ada");
    // Its short link no longer opens the join page: it opens the app in Peel.
    assert.deepEqual(await invites.resolveShort(a.shortLink!.split("/public/i/")[1]!, BASE), { status: "claimed", peelLink: publicAppLinks(BASE, app).peelLink });
  });

  it("of two people with one link at once, exactly one takes it", async () => {
    const { admin, person } = setup();
    const app = `${WORK}/tasks`;
    const token = tokenOf((await admin(WORK).create({ app })).link!, app);
    const [ada, bob] = await Promise.all([person(WORK, "ada").take({ token }), person(WORK, "bob").take({ token })]);
    assert.equal(ada.invites.length + bob.invites.length, 1);
  });

  it("a token gives nothing for strut's own invite, another package's, a cancelled one, or one not strut's", async () => {
    const { admin, person, invites } = setup();
    const own = await invites.create({ base: BASE });
    const theirs = await admin(OTHER).create({ app: `${OTHER}/tasks` });
    const cancelled = await admin(WORK).create({ app: `${WORK}/tasks` });
    assert.deepEqual(await admin(WORK).cancel(cancelled.code), { code: cancelled.code, status: "cancelled" });
    await assert.rejects(admin(WORK).cancel(theirs.code), refused("unknown_invite"), "another package's to cancel");
    await assert.rejects(admin(WORK).cancel(own.code), refused("unknown_invite"), "strut's own to cancel");
    for (const token of [tokenOf(own.link!, TASKS_APP), tokenOf(theirs.link!, `${OTHER}/tasks`), tokenOf(cancelled.link!, `${WORK}/tasks`), "strut-invite.forged", "nonsense"]) {
      assert.deepEqual((await person(WORK, "ada").take({ token })).invites, [], token);
    }
    // Not even its own package's door hands strut's own invite out.
    assert.deepEqual((await person(OTHER, "ada").take({ token: tokenOf(own.link!, TASKS_APP) })).invites, []);
  });

  it("a web invite's person is the one its link signs in, until it is revoked", async () => {
    const { admin, person, invites } = setup();
    const app = `${WORK}/tasks`;
    const w = await admin(WORK).create({ app, peel: false, name: "Ada", note: "the scanner" });
    assert.equal(w.peel, false);
    assert.equal(w.app, app);
    assert.equal(w.status, "unused");
    assert.ok(w.qrSvg?.startsWith("<svg"));
    const short = w.shortLink!.split("/public/i/")[1]!;
    assert.deepEqual(await invites.claimKey(short, "p256:ada"), { ok: true, person: "p256:ada" });
    // A second browser signs in as the same person.
    assert.deepEqual(await invites.claimKey(short, "p256:ada-phone"), { ok: true, person: "p256:ada" });

    assert.deepEqual((await person(WORK, "p256:ada").take()).invites.map((i) => i.code), [w.code]);
    assert.deepEqual((await person(OTHER, "p256:ada").take()).invites, [], "another package's door");
    assert.equal(await invites.ofPerson("p256:ada"), undefined, "strut's task store gives nothing by a package's invite");
    const listed = (await admin(WORK).list()).invites.find((i) => i.code === w.code)!;
    assert.equal(listed.status, "active");
    assert.equal(listed.takenBy, "p256:ada");
    assert.ok(listed.qrSvg?.startsWith("<svg"));

    await assert.rejects(admin(OTHER).cancel(w.code), refused("unknown_invite"));
    assert.deepEqual(await admin(WORK).cancel(w.code), { code: w.code, status: "revoked" });
    assert.deepEqual((await person(WORK, "p256:ada").take()).invites, [], "revoked: it lets them in no more");
  });

  it("a take is a person's call", async () => {
    const { door } = setup();
    await assert.rejects(door(WORK, { app: { name: `${WORK}/tasks` } }).take(), refused("forbidden"));
  });
});

/** A step that calls its bag's `invites` (op `has`: whether it holds one). */
const INVITE_STEP = (type: string) => `
import { defineStep, z } from "strut";
export default defineStep({
  type: ${JSON.stringify(type)},
  description: "invite door probe",
  input: z.object({ op: z.string(), args: z.any().optional() }),
  output: z.any(),
  async run(cfg, ctx) {
    const invites = ctx.services.invites;
    if (cfg.op === "has") return { has: !!invites };
    if (!invites) throw new Error("no invites on this step's bag");
    return { result: await invites[cfg.op](cfg.args) };
  },
});
`;

describe("requires.invites on a real strut", () => {
  const saved = process.env["STRUT_API_KEY"];
  let root = "";
  let strut: Strut;
  const writeTree = async (files: Record<string, string>, name: string) => {
    const dir = join(root, "src", name);
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    return dir;
  };
  const install = async (files: Record<string, string>, name: string) => {
    const res = await strut.app.request("/packages/install", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ref: `file:${await writeTree(files, name)}` }) });
    const body = (await res.json()) as InstallResult & { error?: string };
    assert.equal(res.status, 201, body.error);
    return body;
  };
  /** Runs `type` as one step of a workflow, as `actor`. */
  const call = async (type: string, op: string, args?: unknown, actor = "staff-1") =>
    strut.run(flow("t", { input: z.object({}).passthrough(), steps: [step("s", type, { op, ...(args === undefined ? {} : { args }) })] }), {}, { actor });

  before(async () => {
    delete process.env["STRUT_API_KEY"];
    root = await mkdtemp(join(tmpdir(), "strut-package-invites-"));
    strut = await createStrut({
      workspace: new WorkspaceManager(join(root, "ws")),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      builder: false,
      orchestrator: false,
      autoResume: false,
      systemWorkflows: false,
      browserWorkflows: false,
      privacyWorkflows: false,
      mediaWorkflows: false,
      views: false,
      concepts: false,
      stt: false,
      jamie: false,
      earnings: false,
      tasksApp: false,
      publicUrl: BASE,
    });
    await install({ "strut.yaml": "package: acme/inviter\nversion: 0.1.0\nrequires:\n  invites: true\n", "steps/invite.ts": INVITE_STEP("acme/inviter/invite") }, "inviter");
    await install({ "strut.yaml": "package: acme/plain\nversion: 0.1.0\n", "steps/invite.ts": INVITE_STEP("acme/plain/invite") }, "plain");
  });
  after(async () => {
    await strut?.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    if (saved !== undefined) process.env["STRUT_API_KEY"] = saved;
  });

  it("reads the grant from strut.yaml, strictly", async () => {
    const dir = await writeTree({ "strut.yaml": "package: acme/bad\nversion: 0.1.0\nrequires:\n  invites: sure\n" }, "bad");
    await assert.rejects(readPackage(dir), /requires\.invites is true or left out/);
  });

  it("records it on the install: GET /packages says which package invites", async () => {
    const { packages } = (await (await strut.app.request("/packages")).json()) as { packages: InstalledPackage[] };
    assert.equal(packages.find((p) => p.package === "acme/inviter")?.invites, true);
    assert.equal(packages.find((p) => p.package === "acme/plain")?.invites, undefined);
  });

  it("puts invites on the granted package's steps alone, bound to it and to the call", async () => {
    assert.deepEqual((await call("acme/inviter/invite", "has")).output, { has: true });
    assert.deepEqual((await call("acme/plain/invite", "has")).output, { has: false });
    assert.equal((strut.services as Record<string, unknown>)["invites"], undefined, "never on the shared bag");

    // A run is no admin's page: it makes, lists and cancels none (the door's own tests above go through an admin's).
    for (const op of ["create", "list", "cancel"]) {
      const refused = await call("acme/inviter/invite", op, op === "create" ? { app: "acme/inviter/tasks" } : op === "cancel" ? "x" : undefined);
      assert.equal(refused.status, "error", op);
      assert.match(refused.error?.message ?? "", /^forbidden: .* is for an admin, on one of acme\/inviter's own pages/, op);
    }
    // A person's call takes: none yet.
    const taken = await call("acme/inviter/invite", "take", {}, "ada");
    assert.equal(taken.status, "success", taken.error?.message);
    assert.deepEqual(taken.output, { result: { invites: [] } });
  });
});
