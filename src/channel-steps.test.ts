import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { createChannels, channelNameProblem, type ChannelFrame, type Channels, type ChannelTransport } from "./channels.js";
import { defineStep, type AppRef, type Flow, type StepRegistry } from "./core.js";
import { runWorkflow } from "./runner.js";
import { runStep } from "./run-step.js";
import { MemoryRunStore } from "./store.js";
import { createRegistry } from "./steps/registry.js";
import { grantRefusal } from "./apps/tools.js";
import { manifestSchema } from "./apps/manifest.js";
import type { AppsCapability, AppVersionManifest } from "./apps/apps.js";
import { verifyDeviceToken } from "./auth.js";
import { fenceStep } from "./packages/fence.js";

// The channel/* steps (plans/app-channels.md §5): code an app runs — a step
// its page called, a workflow it launched — sends and reads in process,
// stamped as itself; a page never calls them.

class Sock implements ChannelTransport {
  frames: ChannelFrame[] = [];
  send(text: string) {
    this.frames.push(JSON.parse(text) as ChannelFrame);
  }
  messages() {
    return this.frames.flatMap((f) => (f.op === "message" ? [f.message] : []));
  }
}

const chess: AppRef = { name: "chess", version: "v1" };

/** A referee the page calls: checks nothing here, sends the board as its state. */
const gameMove = defineStep({
  type: "game/move",
  description: "a referee",
  input: z.object({ board: z.any() }),
  output: z.any(),
  async run(cfg, ctx) {
    return ctx.registry!["channel/send"]!.run({ channel: "g1", key: "board", data: cfg.board }, ctx);
  },
});

let registry: StepRegistry;
let channels: Channels;
let services: Record<string, unknown>;
let watcher: Sock;

beforeEach(async () => {
  registry ??= await createRegistry([gameMove]);
  channels = createChannels({ timers: false, gatherMs: 5 });
  services = { channels };
  watcher = new Sock();
  channels.connect(chess, { actor: "carol", transport: watcher }).receive({ op: "join", channel: "g1" });
});

const flow = (name: string, steps: Flow["steps"]): Flow => ({ name, input: z.any(), steps });
const run = (f: Flow, opts: { app?: AppRef; actor?: string } = {}) =>
  runWorkflow(f, {}, registry, { services, store: new MemoryRunStore(), ...(opts.app ? { app: opts.app } : {}), ...(opts.actor ? { actor: opts.actor } : {}) });

describe("the channel steps", () => {
  it("a step the page called sends as itself: its board is its own, whichever player set it off", async () => {
    for (const [actor, board] of [["alice", 1], ["bob", 2]] as const) {
      const res = await runStep("game/move", registry, services, { config: { board }, app: chess, actor }, { store: new MemoryRunStore() });
      assert.equal(res.status, "success", res.error?.message);
    }
    assert.deepEqual(
      watcher.messages().map((m) => [m.from, m.key, m.data]),
      [[{ actor: "alice", code: "game/move" }, "board", 1], [{ actor: "bob", code: "game/move" }, "board", 2]],
    );
    const read = await channels.read(chess, "g1");
    assert.deepEqual(read.messages.map((m) => m.data), [2], "one board: the referee's latest");
  });

  it("a workflow the app launched sends as the workflow, and its read waits for the next message", async () => {
    const res = await run(flow("referee", [{ id: "announce", type: "channel/send", config: { channel: "g1", data: { winner: "alice" } } }]), { app: chess, actor: "bob" });
    assert.equal(res.status, "success", res.error?.message);
    assert.deepEqual(watcher.messages().at(-1)?.from, { actor: "bob", code: "referee" });

    const { cursor } = await channels.read(chess, "g1");
    const waiting = run(flow("ai-player", [{ id: "look", type: "channel/read", config: { channel: "g1", since: cursor, wait: 5_000 } }]), { app: chess });
    await new Promise((r) => setTimeout(r, 20));
    channels.send(chess, { code: "game/move" }, "g1", [{ data: "e4" }]);
    const read = await waiting;
    assert.equal(read.status, "success", read.error?.message);
    const out = read.output as { messages: Array<{ data: unknown }>; members: Array<{ actor?: string }> };
    assert.deepEqual(out.messages.map((m) => m.data), ["e4"]);
    assert.deepEqual(out.members.map((m) => m.actor), ["carol"]);
  });

  it("channel/derive: the same scope the same name, another scope or app another, a name the channel format takes", async () => {
    const derive = async (scope: string, app = chess) => {
      const res = await run(flow("gate", [{ id: "d", type: "channel/derive", config: { scope } }]), { app });
      assert.equal(res.status, "success", res.error?.message);
      return (res.output as { channel: string }).channel;
    };
    const a = await derive("game-7:1");
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.equal(channelNameProblem(a), null);
    assert.equal(await derive("game-7:1"), a);
    assert.notEqual(await derive("game-7:2"), a, "a new epoch, a new room");
    assert.notEqual(await derive("game-7:1", { name: "go", version: "v1" }), a);
  });

  it("channel/device-token mints a token for one device and one channel of this app, which the device socket takes", async () => {
    const res = await run(flow("gate", [{ id: "t", type: "channel/device-token", config: { channel: "g1", device: "board-1", ttlSec: 60 } }]), { app: chess });
    assert.equal(res.status, "success", res.error?.message);
    const out = res.output as { token: string; path: string; channel: string; device: string; expiresAt: number };
    assert.equal(out.path, "/channels/device");
    assert.deepEqual(verifyDeviceToken(out.token), { app: "chess", version: "v1", channel: "g1", device: "board-1", iat: out.expiresAt - 60_000, exp: out.expiresAt });
    const bad = await run(flow("gate", [{ id: "t", type: "channel/device-token", config: { channel: "no spaces", device: "board-1" } }]), { app: chess });
    assert.equal(bad.status, "error");
  });

  it("channel/revoke puts a channel's sockets out, or one device's, never both at once", async () => {
    const board = new Sock();
    channels.connectDevice(chess, { device: "board-1", channel: "g1", until: Date.now() + 60_000, transport: board });
    const byDevice = await run(flow("rotate", [{ id: "r", type: "channel/revoke", config: { device: "board-1", reason: "moved" } }]), { app: chess });
    assert.deepEqual(byDevice.output, { revoked: 1 });
    assert.ok(board.frames.some((f) => f.op === "error" && f.error === "moved"));
    const byChannel = await run(flow("rotate", [{ id: "r", type: "channel/revoke", config: { channel: "g1" } }]), { app: chess });
    assert.deepEqual(byChannel.output, { revoked: 1 }, "the watcher");
    assert.ok(watcher.frames.some((f) => f.op === "error" && f.channel === "g1"));
    const both = await run(flow("rotate", [{ id: "r", type: "channel/revoke", config: { channel: "g1", device: "board-1" } }]), { app: chess });
    assert.equal(both.status, "error");
  });

  it("without an app every channel step refuses: a channel is an app's", async () => {
    for (const [type, config] of [
      ["channel/send", { channel: "g1", data: 1 }],
      ["channel/read", { channel: "g1" }],
      ["channel/derive", { scope: "x" }],
      ["channel/device-token", { channel: "g1", device: "board-1" }],
      ["channel/revoke", { channel: "g1" }],
    ] as const) {
      const res = await run(flow("loose", [{ id: "s", type, config }]));
      assert.equal(res.status, "error", type);
      assert.match(res.error?.message ?? "", /a channel is an app's/, type);
    }
    assert.equal(watcher.messages().length, 0);
  });

  it("a page never calls them, whatever its grants say", () => {
    const manifest = manifestSchema.parse({ title: "Chess", grants: { steps: ["channel/*", "game/move"] } });
    for (const type of ["channel/send", "channel/read", "channel/derive", "channel/device-token", "channel/revoke"]) {
      assert.match(grantRefusal(type, {}, manifest, registry) ?? "", /not a thing a page does/, type);
    }
    assert.equal(grantRefusal("game/move", {}, manifest, registry), null, "the referee it grants, the page calls");
  });
});

describe("cross-app channel/send, channel/derive and channel/device-token", () => {
  const adminApp: AppRef = { name: "stakwork/stakwork/admin", version: "v1" };
  const tasksApp: AppRef = { name: "stakwork/stakwork/tasks", version: "v1" };
  const scannerApp: AppRef = { name: "dissertation-scanner", version: "v3" };
  const otherWorkerApp: AppRef = { name: "other-scanner", version: "v1" };
  const unrelatedApp: AppRef = { name: "unrelated-app", version: "v1" };

  const manifests: Record<string, AppVersionManifest> = {
    [adminApp.name]: { version: "v1", manifest: manifestSchema.parse({ title: "Admin" }), seeded: false, package: "stakwork/stakwork" },
    [tasksApp.name]: { version: "v1", manifest: manifestSchema.parse({ title: "Tasks" }), seeded: false, package: "stakwork/stakwork" },
    [scannerApp.name]: { version: "v3", manifest: manifestSchema.parse({ title: "Dissertation Scanner", worker: "stakwork/stakwork" }), seeded: false },
    [otherWorkerApp.name]: { version: "v1", manifest: manifestSchema.parse({ title: "Other Scanner", worker: "other/pkg" }), seeded: false },
    [unrelatedApp.name]: { version: "v1", manifest: manifestSchema.parse({ title: "Unrelated" }), seeded: false },
  };
  const fakeApps = {
    manifestOf: async (name: string) => manifests[name] ?? null,
  } as unknown as AppsCapability;

  /** Package step that derives a worker's private channel for `ctx.app` (e.g. stakwork/stakwork/me). */
  const pkgMe = fenceStep(
    defineStep({
      type: "stakwork/stakwork/me",
      description: "derive worker channel for invoking app",
      input: z.object({ workerId: z.string() }),
      output: z.object({ channel: z.string() }),
      async run(cfg, ctx) {
        return (await ctx.registry!["channel/derive"]!.run({ scope: `worker:${cfg.workerId}` }, ctx)) as { channel: string };
      },
    }),
    { package: "stakwork/stakwork", secrets: [] },
  );

  /** Package step that derives + sends a cross-app update (e.g. stakwork/stakwork/review). */
  const pkgReview = fenceStep(
    defineStep({
      type: "stakwork/stakwork/review",
      description: "push review verdict to another app",
      input: z.object({ targetApp: z.string(), workerId: z.string(), verdict: z.string() }),
      output: z.object({ channel: z.string(), cursor: z.string() }),
      async run(cfg, ctx) {
        const { channel } = (await ctx.registry!["channel/derive"]!.run({ app: cfg.targetApp, scope: `worker:${cfg.workerId}` }, ctx)) as {
          channel: string;
        };
        const { cursor } = (await ctx.registry!["channel/send"]!.run(
          { app: cfg.targetApp, channel, data: { verdict: cfg.verdict } },
          ctx,
        )) as { cursor: string };
        return { channel, cursor };
      },
    }),
    { package: "stakwork/stakwork", secrets: [] },
  );

  /** Package step called from a worker app pushing back to the package's admin app. */
  const pkgSubmit = fenceStep(
    defineStep({
      type: "stakwork/stakwork/submit",
      description: "worker submits answer and notifies admin app",
      input: z.object({ taskId: z.string() }),
      output: z.any(),
      async run(cfg, ctx) {
        return ctx.registry!["channel/send"]!.run(
          { app: adminApp.name, channel: "inbox", data: { taskId: cfg.taskId } },
          ctx,
        );
      },
    }),
    { package: "stakwork/stakwork", secrets: [] },
  );

  /** Non-package step trying to target another app. */
  const bareStep = defineStep({
    type: "bare/pusher",
    description: "non-package step",
    input: z.object({ targetApp: z.string() }),
    output: z.any(),
    async run(cfg, ctx) {
      return ctx.registry!["channel/send"]!.run({ app: cfg.targetApp, channel: "lobby", data: { hi: true } }, ctx);
    },
  });

  /** Third-party package step trying to target stakwork/stakwork apps. */
  const otherPkgStep = fenceStep(
    defineStep({
      type: "other/pkg/probe",
      description: "third-party package step",
      input: z.object({ targetApp: z.string() }),
      output: z.any(),
      async run(cfg, ctx) {
        return ctx.registry!["channel/send"]!.run({ app: cfg.targetApp, channel: "lobby", data: { hi: true } }, ctx);
      },
    }),
    { package: "other/pkg", secrets: [] },
  );

  let pkgRegistry: StepRegistry;
  let pkgServices: Record<string, unknown>;

  beforeEach(async () => {
    pkgRegistry ??= await createRegistry([pkgMe, pkgReview, pkgSubmit, bareStep, otherPkgStep]);
    pkgServices = { channels, apps: fakeApps };
  });

  it("package step can derive and push to another app in the same package", async () => {
    const tasksSock = new Sock();
    // Derive from stakwork/stakwork/tasks's own context (default ctx.app)
    const selfRes = await runStep("stakwork/stakwork/me", pkgRegistry, pkgServices, { config: { workerId: "w1" }, app: tasksApp }, { store: new MemoryRunStore() });
    assert.equal(selfRes.status, "success", selfRes.error?.message);
    const derived = (selfRes.output as { channel: string }).channel;
    channels.connect(tasksApp, { actor: "w1", transport: tasksSock }).receive({ op: "join", channel: derived });

    // Review invoked from stakwork/stakwork/admin pushes to stakwork/stakwork/tasks
    const revRes = await runStep(
      "stakwork/stakwork/review",
      pkgRegistry,
      pkgServices,
      { config: { targetApp: tasksApp.name, workerId: "w1", verdict: "rejected" }, app: adminApp, actor: "ada" },
      { store: new MemoryRunStore() },
    );
    assert.equal(revRes.status, "success", revRes.error?.message);
    assert.equal((revRes.output as { channel: string }).channel, derived, "cross-app derive matches same-app derive");
    assert.deepEqual(
      tasksSock.messages().map((m) => [m.from, m.data]),
      [[{ actor: "ada", code: "stakwork/stakwork/review" }, { verdict: "rejected" }]],
    );
  });

  it("package step can derive and push to a worker app declaring worker: <package>", async () => {
    const scannerSock = new Sock();
    // Worker app invokes stakwork/stakwork/me -> derives deterministic channel for dissertation-scanner
    const meRes = await runStep(
      "stakwork/stakwork/me",
      pkgRegistry,
      pkgServices,
      { config: { workerId: "w42" }, app: scannerApp, actor: "w42" },
      { store: new MemoryRunStore() },
    );
    assert.equal(meRes.status, "success", meRes.error?.message);
    const workerChannel = (meRes.output as { channel: string }).channel;
    channels.connect(scannerApp, { actor: "w42", transport: scannerSock }).receive({ op: "join", channel: workerChannel });

    // Admin app invokes stakwork/stakwork/review -> derives same channel for dissertation-scanner and pushes
    const revRes = await runStep(
      "stakwork/stakwork/review",
      pkgRegistry,
      pkgServices,
      { config: { targetApp: scannerApp.name, workerId: "w42", verdict: "approved" }, app: adminApp, actor: "ada" },
      { store: new MemoryRunStore() },
    );
    assert.equal(revRes.status, "success", revRes.error?.message);
    assert.equal((revRes.output as { channel: string }).channel, workerChannel);
    assert.deepEqual(
      scannerSock.messages().map((m) => [m.from, m.data]),
      [[{ actor: "ada", code: "stakwork/stakwork/review" }, { verdict: "approved" }]],
    );

    // Worker app invokes stakwork/stakwork/submit -> pushes back to stakwork/stakwork/admin
    const adminSock = new Sock();
    channels.connect(adminApp, { actor: "ada", transport: adminSock }).receive({ op: "join", channel: "inbox" });
    const subRes = await runStep(
      "stakwork/stakwork/submit",
      pkgRegistry,
      pkgServices,
      { config: { taskId: "t-9" }, app: scannerApp, actor: "w42" },
      { store: new MemoryRunStore() },
    );
    assert.equal(subRes.status, "success", subRes.error?.message);
    assert.deepEqual(
      adminSock.messages().map((m) => [m.from, m.data]),
      [[{ actor: "w42", code: "stakwork/stakwork/submit" }, { taskId: "t-9" }]],
    );
  });

  it("package workflow lets a device into its own app's room, or a worker app's, whichever app launched it", async () => {
    const room = (app: string) =>
      flow("stakwork/stakwork/room", [
        { id: "room", type: "channel/derive", config: { app, scope: "r1" } },
        { id: "device", type: "channel/device-token", config: { app, channel: "{{ room.channel }}", device: "rover-7" } },
      ]);
    // Another package's app launched it (a robot paired there), and nobody's did (a schedule).
    for (const by of [{ app: unrelatedApp }, {}]) {
      for (const target of [tasksApp, scannerApp]) {
        const res = await runWorkflow(room(target.name), {}, pkgRegistry, { services: pkgServices, store: new MemoryRunStore(), ...by });
        assert.equal(res.status, "success", res.error?.message);
        const claims = verifyDeviceToken((res.output as { token: string }).token);
        assert.equal(claims?.app, target.name);
        assert.equal(claims?.version, target.version, "the app's live version, which the device socket checks");
        assert.equal(claims?.device, "rover-7");
      }
    }
    const gone = await runWorkflow(room("stakwork/stakwork/gone"), {}, pkgRegistry, { services: pkgServices, store: new MemoryRunStore() });
    assert.equal(gone.status, "error");
    assert.match(gone.error?.message ?? "", /no app "stakwork\/stakwork\/gone"/);
  });

  it("refuses cross-app push, derive and device tokens for unrelated apps, apps of another worker package, or unknown apps", async () => {
    for (const target of [unrelatedApp.name, otherWorkerApp.name, "other/pkg/admin", "nonexistent-app"]) {
      const sendRes = await runWorkflow(
        flow("stakwork/stakwork/notify", [{ id: "s", type: "channel/send", config: { app: target, channel: "g1", data: 1 } }]),
        {},
        pkgRegistry,
        { services: pkgServices, store: new MemoryRunStore(), app: adminApp },
      );
      assert.equal(sendRes.status, "error", `send to ${target} must fail`);
      assert.match(sendRes.error?.message ?? "", /outside package stakwork\/stakwork/, target);

      const deriveRes = await runWorkflow(
        flow("stakwork/stakwork/notify", [{ id: "d", type: "channel/derive", config: { app: target, scope: "w1" } }]),
        {},
        pkgRegistry,
        { services: pkgServices, store: new MemoryRunStore(), app: adminApp },
      );
      assert.equal(deriveRes.status, "error", `derive for ${target} must fail`);
      assert.match(deriveRes.error?.message ?? "", /outside package stakwork\/stakwork/, target);

      const tokenRes = await runWorkflow(
        flow("stakwork/stakwork/notify", [{ id: "t", type: "channel/device-token", config: { app: target, channel: "g1", device: "rover-7" } }]),
        {},
        pkgRegistry,
        { services: pkgServices, store: new MemoryRunStore(), app: adminApp },
      );
      assert.equal(tokenRes.status, "error", `a device token for ${target} must fail`);
      assert.match(tokenRes.error?.message ?? "", /outside package stakwork\/stakwork/, target);
    }
  });

  it("refuses cross-app target from a non-package step or workflow, even when invoked from a package app", async () => {
    const stepRes = await runStep(
      "bare/pusher",
      pkgRegistry,
      pkgServices,
      { config: { targetApp: tasksApp.name }, app: adminApp },
      { store: new MemoryRunStore() },
    );
    assert.equal(stepRes.status, "error");
    assert.match(stepRes.error?.message ?? "", /only allowed from a step or workflow belonging to a package/);

    const wfRes = await runWorkflow(
      flow("loose", [{ id: "s", type: "channel/send", config: { app: tasksApp.name, channel: "g1", data: 1 } }]),
      {},
      pkgRegistry,
      { services: pkgServices, store: new MemoryRunStore(), app: adminApp },
    );
    assert.equal(wfRes.status, "error");
    assert.match(wfRes.error?.message ?? "", /only allowed from a step or workflow belonging to a package/);

    const tokenRes = await runWorkflow(
      flow("loose", [{ id: "t", type: "channel/device-token", config: { app: tasksApp.name, channel: "g1", device: "rover-7" } }]),
      {},
      pkgRegistry,
      { services: pkgServices, store: new MemoryRunStore(), app: adminApp },
    );
    assert.equal(tokenRes.status, "error");
    assert.match(tokenRes.error?.message ?? "", /only allowed from a step or workflow belonging to a package/);
  });

  it("fenced third-party package step inside a stakwork/stakwork workflow cannot impersonate stakwork/stakwork", async () => {
    const res = await runWorkflow(
      flow("stakwork/stakwork/outer", [{ id: "p", type: "other/pkg/probe", config: { targetApp: scannerApp.name } }]),
      {},
      pkgRegistry,
      { services: pkgServices, store: new MemoryRunStore(), app: adminApp },
    );
    assert.equal(res.status, "error");
    assert.match(res.error?.message ?? "", /outside package other\/pkg/);
  });

  it("package workflow without ctx.app can push to its own app or worker app, and explicit same-app keeps preview isolation", async () => {
    const scannerSock = new Sock();
    channels.connect(scannerApp, { actor: "w1", transport: scannerSock }).receive({ op: "join", channel: "updates" });
    const bgRes = await runWorkflow(
      flow("stakwork/stakwork/sweep", [{ id: "s", type: "channel/send", config: { app: scannerApp.name, channel: "updates", data: { done: true } } }]),
      {},
      pkgRegistry,
      { services: pkgServices, store: new MemoryRunStore() },
    );
    assert.equal(bgRes.status, "success", bgRes.error?.message);
    assert.deepEqual(scannerSock.messages().map((m) => m.data), [{ done: true }]);

    // Explicit app === ctx.app.name preserves preview version isolation
    const previewApp: AppRef = { name: "chess", version: "preview-0123456789ab" };
    const previewSock = new Sock();
    channels.connect(previewApp, { actor: "carol", transport: previewSock }).receive({ op: "join", channel: "g1" });
    const sameRes = await runWorkflow(
      flow("referee", [{ id: "s", type: "channel/send", config: { app: "chess", channel: "g1", data: "preview-only" } }]),
      {},
      pkgRegistry,
      { services: pkgServices, store: new MemoryRunStore(), app: previewApp },
    );
    assert.equal(sameRes.status, "success", sameRes.error?.message);
    assert.deepEqual(previewSock.messages().map((m) => m.data), ["preview-only"]);
    assert.equal(watcher.messages().length, 0, "live chess socket did not receive preview message");
  });
});
