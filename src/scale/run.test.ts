/**
 * THE SCALE RUN (plans/scale-tests.md item 6) on two struts in one
 * process: the TARGET, served over HTTP on 127.0.0.1 with a public app and
 * its journeys, and the LOCAL strut that runs `scale`, peered to it with
 * the target's key (an admin's link). The phones' browser is a stand-in
 * (`fakePhones`): each page makes its calls through the fetch the run
 * hands it (the target at its own address, the test's token, the visitor's
 * session) and paints frames; everything else is real — the test, the
 * sign-ups, the recording, the replays under the pass, the pulse, the
 * wall, the cleanup.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createStrut, type Strut } from "../createStrut.js";
import { WorkspaceManager } from "../workspace.js";
import { MemoryRunStore } from "../store.js";
import { createRegistry } from "../steps/registry.js";
import { kitForTests } from "../test-util/app-kit.js";
import { setEnv } from "../test-util/public-door.js";
import { STRUT_ORIGIN, frameThrottle } from "../browser/service.js";
import { peersCapability, peerStore } from "../peers.js";
import { httpCapability } from "../capabilities.js";
import { FileSecretStore } from "../secret-store.js";
import type { JourneyCalls } from "../journeys/calls.js";
import { createScale, SCALE_APP } from "./scale.js";
import { createWalls, SCALE_OFF, type LiveWall } from "./live.js";
import scaleStep from "../steps/lib/app/scale.js";
import { sortHttp } from "./replay.js";
import { copyStart, jittered, PACE_JITTER, runScale, type ScaleEstimate, type ScaleResult } from "./run.js";
import type { PhoneBrowser } from "./phone.js";

const KEY = "scale-run-test-key";
const auth = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
const TIMING = { tickMs: 100, coolMs: 300, windowS: 1, brokenS: 2, deleteTriesMs: 5_000 };

const PLAY = "claim: A visitor plays a round\nsteps:\n  - open: .\n  - expect: { text: [game] }\n  - check: { step: log, config: { message: hi }, expect: { logged: true } }\n  - judge: The round is on screen\n";
const AS_ADMIN = "claim: An admin looks at the game\nas: admin\nsteps:\n  - open: .\n";

/** The target: one public app, `game`, with two journeys; per-address budgets of `perMinute`. */
async function openTarget(root: string, perMinute: number) {
  const workspace = new WorkspaceManager(join(root, "target-ws"));
  const strut = await createStrut({
    workspace, store: new MemoryRunStore(), kit: await kitForTests(), registry: await createRegistry([]), dataDir: join(root, "target-data"),
    scheduler: false, serveUi: false, views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
    browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, journeyWorkflows: false,
    publicRequestsPerMinute: perMinute,
  });
  const dir = join(root, "apps", "game");
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "journeys"), { recursive: true });
  await writeFile(join(dir, "app.yaml"), "title: game\n");
  await writeFile(join(dir, "src", "App.tsx"), 'export default function App() { return <p className="p-2">game</p>; }\n');
  await writeFile(join(dir, "journeys", "play.yaml"), PLAY);
  await writeFile(join(dir, "journeys", "as-admin.yaml"), AS_ADMIN);
  const r = await strut.apps.publish(dir, "game", { surface: "person" });
  assert.ok(r.ok, r.ok ? "" : r.errors.join("\n"));
  const hidden = join(root, "apps", "hidden");
  await mkdir(join(hidden, "src"), { recursive: true });
  await mkdir(join(hidden, "journeys"), { recursive: true });
  await writeFile(join(hidden, "app.yaml"), "title: hidden\n");
  await writeFile(join(hidden, "src", "App.tsx"), "export default function App() { return <p>hidden</p>; }\n");
  await writeFile(join(hidden, "journeys", "look.yaml"), "claim: Someone looks\nsteps:\n  - open: .\n");
  assert.ok((await strut.apps.publish(hidden, "hidden", { surface: "person" })).ok);
  const view = await strut.app.request("/public-view", { method: "PUT", headers: auth, body: JSON.stringify({ apps: [{ name: "game" }], visitors: { signIn: ["key"] } }) });
  assert.equal(view.status, 200, await view.text());
  let server!: Server;
  const base = await new Promise<string>((ok) => {
    server = serve({ fetch: strut.app.fetch, port: 0, hostname: "127.0.0.1" }, (info: AddressInfo) => ok(`http://127.0.0.1:${info.port}`)) as Server;
  });
  const get = async (path: string) => (await strut.app.request(path, { headers: auth })).json() as Promise<any>;
  return { strut, base, get, close: () => new Promise<void>((r) => server.close(() => r())) };
}

/** A phone's page, made of what a real one does: it reads the app's public
 *  document, then makes two `step_run` calls through the fetch it is
 *  answered by — a write with the person's id, a page-made UUID and a note,
 *  then one carrying the note back from the first answer — and paints. */
function fakePhones(o: { failExpect?: () => boolean; keys?: string[] } = {}): PhoneBrowser & { held: Set<string>; max: number; big: string[] } {
  const held = new Set<string>();
  const phones = {
    held,
    max: 0,
    /** Each cast that started, or turned, full size. */
    big: [] as string[],
    hold(k: string) {
      held.add(k);
      phones.max = Math.max(phones.max, held.size);
    },
    async release(k: string) {
      held.delete(k);
    },
    async cast(k: string, onFrame: (jpeg: Buffer) => void, focused: boolean) {
      const throttle = frameThrottle(onFrame);
      let n = 0;
      if (focused) phones.big.push(k);
      const timer = setInterval(() => throttle.push(Buffer.from(`jpeg:${k}:${++n}`)), 20);
      return {
        close: async () => {
          clearInterval(timer);
          throttle.stop();
        },
        resize: async (on: boolean) => {
          if (on) phones.big.push(k);
        },
      };
    },
    driver(d: Parameters<PhoneBrowser["driver"]>[0]) {
      let current: { name: string; actor: string } | undefined;
      const opened: string[] = [];
      const visit = randomUUID();
      return {
        async as(p: { name: string; actor: string }) {
          current = { name: p.name, actor: p.actor };
        },
        async open(arg: unknown) {
          const app = typeof arg === "string" ? arg : (arg as { app: string }).app;
          const who = current!;
          o.keys?.push(d.key);
          d.calls?.start();
          const fetch = d.calls ? d.calls.wrap(d.strut, who.name, who.actor) : d.strut;
          const doc = await (await fetch(new Request(`${STRUT_ORIGIN}/public/apps/${app}/document`), who.actor)).text();
          const identity = /<meta name="strut-app-token" content="([^"]+)">/.exec(doc)?.[1]?.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
          assert.ok(identity, `the public document carries the app's identity: ${doc.slice(0, 200)}`);
          const call = async (config: unknown) => {
            const res = await fetch(
              new Request(`${STRUT_ORIGIN}/public/mcp`, {
                method: "POST",
                headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-strut-visit": visit },
                body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { type: "app/state", app: identity, config } } }),
              }),
              who.actor,
            );
            const text = await res.text();
            let body: unknown = text;
            try {
              body = JSON.parse(text);
            } catch {
              /* an event stream */
            }
            return sortHttp({ ok: res.ok, status: res.status, headers: {}, body }).answer as { state?: { note?: string } } | undefined;
          };
          const first = await call({ set: { who: who.actor, round: randomUUID(), note: "a long note" } });
          await new Promise((r) => setTimeout(r, 30));
          await call({ set: { echo: first?.state?.note ?? "none" } });
          const key = `${d.key}/${who.name}`;
          opened.push(key);
          await d.onOpen?.(key);
        },
        async tap() {},
        async fill() {},
        async press() {},
        async wait() {},
        async scroll() {},
        async back() {},
        async reload() {},
        async network() {},
        async expect() {
          // A page a person looks at for a moment: it paints meanwhile.
          await new Promise((r) => setTimeout(r, 300));
          return o.failExpect?.() ? ['"boom" on screen'] : [];
        },
        hasPage: () => opened.length > 0,
        async look() {
          return { png: Buffer.alloc(0), text: "", url: STRUT_ORIGIN };
        },
        keys: () => opened,
        async close() {},
      };
    },
  };
  return phones;
}

describe("jitter: copies spread across the ramp, never in lockstep", () => {
  it("copy k starts somewhere in its own slot of the ramp, so two journeys' copies part", () => {
    for (const r of [0, 0.5, 0.999]) {
      for (let k = 0; k < 4; k++) {
        const at = copyStart(k, 4, 8000, () => r);
        assert.ok(at >= k * 2000 && at < (k + 1) * 2000, `copy ${k} at ${at}`);
      }
    }
    assert.notEqual(copyStart(1, 4, 8000, () => 0.1), copyStart(1, 4, 8000, () => 0.7));
    assert.equal(copyStart(3, 4, 0), 0, "no ramp: all at once");
  });

  it("a repeat comes up to a tenth of its pace early or late", () => {
    assert.equal(jittered(1000, () => 0.5), 1000);
    assert.equal(jittered(1000, () => 0), 1000 * (1 - PACE_JITTER));
    assert.ok(jittered(1000, () => 0.999) <= 1000 * (1 + PACE_JITTER));
  });
});

describe("the scale run (plans/scale-tests.md item 6): two struts in one process", () => {
  let root: string;
  let restore: () => void;
  let target: Awaited<ReturnType<typeof openTarget>>;
  let local: Strut;
  let phones = fakePhones();
  let localData: string;

  before(async () => {
    restore = setEnv({ STRUT_API_KEY: KEY });
    root = await mkdtemp(join(tmpdir(), "strut-scale-run-"));
    // Budgets of 30 a minute from one address: the run's sign-ups and calls
    // pass them only under the test's pass.
    target = await openTarget(root, 30);
    localData = join(root, "local-data");
    local = await createStrut({
      workspace: new WorkspaceManager(join(root, "local-ws")), store: new MemoryRunStore(), kit: await kitForTests(), dataDir: localData,
      scheduler: false, serveUi: false, views: false, jamie: false, knowledge: false, job: false, orchestrator: false, builder: false,
      browserWorkflows: false, privacyWorkflows: false, mediaWorkflows: false, journeyWorkflows: false, scale: true,
      services: { scale: createScale({ browser: () => undefined, dataDir: localData, phones: () => phones, timing: TIMING }) },
    });
    const peer = await local.app.request("/peers/target", { method: "PUT", headers: auth, body: JSON.stringify({ baseUrl: target.base, token: KEY }) });
    assert.equal(peer.status, 200, await peer.text());
  });
  after(async () => {
    await local?.close?.().catch(() => {});
    await target?.close().catch(() => {});
    await target?.strut.close?.().catch(() => {});
    await rm(root, { recursive: true, force: true });
    restore();
  });

  const scale = async (input: Record<string, unknown>) => local.run("scale", { peer: "target", ramp: 0.2, hold: 1, ...input });

  it("seeds the scale workflow and its wall, strut/scale, built", async () => {
    assert.ok((await local.workspace.listWorkflows()).some((w) => w.name === "scale"), "the workflow");
    const wall = await local.workspace.getApp(SCALE_APP);
    assert.ok(wall?.active, "the wall app is published");
    const files = await local.app.request(`/apps/${encodeURIComponent(SCALE_APP)}/${wall!.active}/files/dist/index.html`, { headers: auth });
    assert.equal(files.status, 200, "and built");
  });

  it("a box carries none of it by default: no workflow, no wall, and app/scale refuses", async () => {
    assert.ok(!(await target.strut.workspace.listWorkflows()).some((w) => w.name === "scale"), "no workflow");
    assert.equal(await target.strut.workspace.getApp(SCALE_APP), null);
    await assert.rejects(scaleStep.run({ peer: "target", journeys: [{ app: "game", journey: "play", copies: 1 }], ramp: 0, hold: 1, keep: false, estimate: true }, { services: {} } as never), { message: SCALE_OFF });
  });

  it("an estimate starts nothing: no test, no person, no phone", async () => {
    const r = await scale({ journeys: [{ app: "game", journey: "play", copies: 3 }], estimate: true });
    assert.equal(r.status, "success", JSON.stringify(r.error));
    const e = r.output as ScaleEstimate;
    assert.equal(e.estimate, true);
    assert.equal(e.target, target.base);
    assert.deepEqual(e.journeys.map((j) => [j.app, j.journey, j.copies, j.people, j.recording]), [["game", "play", 3, 4, "played"]]);
    assert.equal(e.people, 4);
    assert.deepEqual(e.cost.unknown, ["game/play"], "no play counted its model calls yet");
    assert.deepEqual((await target.get("/tests")).tests, [], "no test was started");
    assert.equal(phones.max, 0, "no phone opened");
  });

  it("a journey played as a member, or of an app not in the public view, is refused up front, naming each", async () => {
    const r = await scale({ journeys: [{ app: "game", journey: "as-admin", copies: 1 }, { app: "hidden", journey: "look", copies: 1 }] });
    assert.equal(r.status, "error");
    assert.match(r.error!.message, /game\/as-admin plays as admin: test people are visitors, never members/);
    assert.match(r.error!.message, /hidden is not in target's public view/);
    assert.deepEqual((await target.get("/tests")).tests, [], "nothing started");
  });

  it("records a journey with no usable recording on the target first, replays its copies as test people under the pass, streams the tiles, and deletes the test", async () => {
    const keys: string[] = [];
    phones = fakePhones({ keys });
    const before = Date.now();
    const running = scale({ journeys: [{ app: "game", journey: "play", copies: 6 }], ramp: 0.3, hold: 2 });
    // The tiles stream: the wall, read through its step while the run goes.
    while (!keys.length) await new Promise((r) => setTimeout(r, 20));
    const runId = /^scale:(.+)\/\d+$/.exec(keys[0]!)![1]!;
    const seen: number[] = [];
    const frames: Array<{ at: number; seq: number }> = [];
    let since = -1;
    let points = 0;
    for (;;) {
      // A wall page with the tile focused: its phone streams at full size.
      const res = await local.app.request("/steps/app/scale-wall/run", { method: "POST", headers: auth, body: JSON.stringify({ config: { run: runId, seen, since, wait: 1000, viewer: "page-1", focus: 0 } }) });
      const w = ((await res.json()) as { output: any }).output;
      assert.equal(w.found, true);
      const t = w.tiles[0];
      assert.equal(t.journey, "play");
      if (t.frame) {
        assert.match(t.frame, /^data:image\/jpeg;base64,/);
        assert.ok(t.seq > (seen[0] ?? 0), "only a newer frame comes back");
        seen[0] = t.seq;
        frames.push({ at: Date.now(), seq: t.seq });
      }
      points += w.pulse.length;
      if (w.pulse.length) since = w.pulse[w.pulse.length - 1].t;
      if (!w.live) break;
    }
    assert.ok(frames.length >= 3, `frames reached the wall: ${frames.length}`);
    const span = (frames.at(-1)!.at - frames[0]!.at) / 1000;
    assert.ok(frames.length <= 6 * Math.max(1, span) + 2, `at most 5 a second: ${frames.length} in ${span} s`);
    assert.ok(points >= 5, "the seconds came too");
    assert.ok(phones.big.length >= 1, "the focused tile's phone was cast at full size");

    const r = await running;
    assert.equal(r.status, "success", JSON.stringify(r.error));
    const out = r.output as ScaleResult;
    const j = out.journeys[0]!;
    assert.equal(j.recording, "played", "its phone recorded it on the target first");
    assert.deepEqual(j.errors, {}, JSON.stringify(out.walls, null, 2));
    assert.ok(j.calls > 30, `the copies replayed it, past the address's 30 a minute under the pass: ${j.calls} calls and sign-ups`);
    assert.ok(j.people >= 5, `as new people each play: ${j.people}`);
    assert.ok(j.p95 > 0);
    assert.equal(out.held, true);
    assert.ok(out.peak >= 2);
    assert.ok(out.pulse.length >= 2);
    assert.deepEqual(out.wall, { kind: "app", app: SCALE_APP, input: { run: runId } });
    assert.equal(out.test.deleted, true);
    assert.deepEqual((await target.get("/tests")).tests, [], "the test is gone, its people cleared");
    assert.equal(phones.held.size, 0, "every phone let go");

    // The recording was kept here, recorded on the target, as a visitor's calls.
    const version = (await target.get("/apps/game")).version as string;
    const kept = JSON.parse(await readFile(join(localData, "scale", "recordings", encodeURIComponent(new URL(target.base).host), "game", version, "play", "calls.json"), "utf8")) as JourneyCalls;
    assert.equal(kept.recordedOn, new URL(target.base).origin);
    assert.equal(kept.calls.length, 2);
    assert.ok(kept.calls.every((c) => c.public && c.app === "game" && c.type === "app/state"));
    assert.deepEqual((kept.calls[0]!.config as { set: { who: unknown } }).set.who, { person: "actor" });
    assert.deepEqual((kept.calls[1]!.config as { set: { echo: unknown } }).set.echo, { from: 0, path: "state.note" });
    assert.ok(Date.now() - before < 30_000);

    // The next run's estimate finds it.
    const e = (await scale({ journeys: [{ app: "game", journey: "play", copies: 2 }], estimate: true })).output as ScaleEstimate;
    assert.equal(e.journeys[0]!.recording, "kept");
  });

  it("stops early once the goal is clearly broken, and still deletes the test", async () => {
    phones = fakePhones({ failExpect: () => true });
    const started = Date.now();
    const r = await scale({ journeys: [{ app: "game", journey: "play", copies: 1 }], ramp: 0, hold: 30, goal: { p95Ms: 60_000, errors: 0 } });
    assert.equal(r.status, "success", JSON.stringify(r.error));
    const out = r.output as ScaleResult;
    assert.equal(out.held, false);
    assert.match(out.stopped ?? "", /^stopped early: \d+ errors?, more than the goal's 0/);
    assert.ok(Date.now() - started < 15_000, "long before the hold ended");
    assert.ok(out.journeys[0]!.errors["expect"]! >= 1, "a phone that cannot see what it expects is an error");
    assert.ok(out.walls.some((w) => w.kind === "errors" && w.errors?.kind === "expect"), "and a wall");
    assert.equal(out.test.deleted, true);
    assert.deepEqual((await target.get("/tests")).tests, []);
  });

  it("under a job, the run puts its wall on the job's card as it starts, and keeps it among its deliverables once it ends", async () => {
    phones = fakePhones();
    const job = `scale-job-${randomUUID()}`;
    const res = await local.app.request("/workflows/scale/run", { method: "POST", headers: auth, body: JSON.stringify({ job, input: { peer: "target", journeys: [{ app: "game", journey: "play", copies: 1 }], ramp: 0, hold: 1 } }) });
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    let run: { status: string; artifacts?: Array<{ kind: string; title: string; app?: { name: string; input?: Record<string, string> } }> } = { status: "" };
    // The run's record and, once it has ended, its deliverables (artifact-refs.ts).
    for (let i = 0; i < 400 && !["success", "error", "cancelled"].includes(run.status); i++) {
      await new Promise((r) => setTimeout(r, 50));
      run = (await (await local.app.request(`/workflows/scale/runs/${runId}`, { headers: auth })).json()) as typeof run;
    }
    assert.equal(run.status, "success", JSON.stringify(run));
    const { updates } = (await (await local.app.request(`/jobs/${encodeURIComponent(job)}/updates`, { headers: auth })).json()) as { updates: Array<{ kind: string; runId?: string; title?: string; detail?: Record<string, unknown> }> };
    const wall = updates.find((u) => u.kind === "app");
    assert.deepEqual(wall && { runId: wall.runId, title: wall.title, detail: wall.detail }, { runId, title: "Scale run", detail: { app: SCALE_APP, input: { run: runId } } }, JSON.stringify(updates));
    const delivered = (await (await local.app.request(`/workflows/scale/runs/${runId}/artifacts`, { headers: auth })).json()) as { artifacts?: typeof run.artifacts } | NonNullable<typeof run.artifacts>;
    const list = Array.isArray(delivered) ? delivered : delivered.artifacts ?? [];
    const kept = list.find((a) => a.kind === "app");
    assert.equal(kept?.title, "Scale run", JSON.stringify(delivered));
    assert.equal(kept?.app?.name, SCALE_APP);
    assert.deepEqual(kept?.app?.input, { run: runId });
  });

  it("a cancelled run stops its load and deletes its test", async () => {
    phones = fakePhones();
    const res = await local.app.request("/workflows/scale/run", { method: "POST", headers: auth, body: JSON.stringify({ input: { peer: "target", journeys: [{ app: "game", journey: "play", copies: 2 }], ramp: 0, hold: 60 } }) });
    assert.equal(res.status, 202, await res.clone().text());
    const { runId } = (await res.json()) as { runId: string };
    for (let i = 0; i < 100 && !(await target.get("/tests")).tests.length; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal((await target.get("/tests")).tests.length, 1, "the run made its test");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await local.app.request(`/workflows/scale/runs/${runId}/cancel`, { method: "POST", headers: auth })).status < 300, true);
    let status = "";
    for (let i = 0; i < 200; i++) {
      status = ((await (await local.app.request(`/workflows/scale/runs/${runId}`, { headers: auth })).json()) as { status: string }).status;
      if (status === "cancelled" || status === "success" || status === "error") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(status, "cancelled");
    assert.deepEqual((await target.get("/tests")).tests, [], "deleted though the run was cancelled");
  });

  it("a run that fails still deletes its test, and the wall says it stopped", async () => {
    const walls = createWalls();
    const failing: typeof walls = {
      ...walls,
      open(run, o) {
        const live = walls.open(run, o);
        return { ...live, second: () => { throw new Error("the wall broke"); } } satisfies LiveWall;
      },
    };
    const secrets = new FileSecretStore(root, "peers-only.json");
    const store = peerStore(secrets);
    await store.set({ id: "target", baseUrl: target.base, token: KEY });
    await assert.rejects(
      runScale(
        { peer: "target", journeys: [{ app: "game", journey: "play", copies: 1 }], ramp: 0, hold: 5 },
        { peers: peersCapability(store), http: httpCapability(), phones: fakePhones(), walls: failing, run: "failing-run", dataDir: localData, wallApp: SCALE_APP, timing: TIMING },
      ),
      /the wall broke/,
    );
    assert.deepEqual((await target.get("/tests")).tests, [], "deleted in the finally");
    const w = await walls.read("failing-run");
    assert.equal(w.live, false);
    assert.equal(w.stopped, "the run failed");
  });
  it("without the test's token the same load meets the address's budget: the pass is what let the copies through", async () => {
    // A replay of the kept recording with no token, from this same address, as the run's copies were.
    const version = (await target.get("/apps/game")).version as string;
    const rec = JSON.parse(await readFile(join(localData, "scale", "recordings", encodeURIComponent(new URL(target.base).host), "game", version, "play", "calls.json"), "utf8")) as JourneyCalls;
    const { createReplay } = await import("./replay.js");
    const r = await createReplay({ http: httpCapability(), target: target.base }).play(rec, 20);
    assert.ok((r.errors["address.requests"] ?? 0) > 0, JSON.stringify(r.errors));
  });

});
