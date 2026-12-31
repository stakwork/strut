import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

import { createStrut, type Strut } from "./createStrut.js";
import { kitForTests } from "./test-util/app-kit.js";
import { fenceStep, holdStep } from "./packages/fence.js";
import { readPackage } from "./packages/format.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryRunStore } from "./store.js";
import { personToken } from "./auth.js";
import { MemorySecretStore, FileSecretStore } from "./secret-store.js";
import { defineStep, withAccessedNodes, type RunEvent, type RunSummary } from "./core.js";
import { createRegistry } from "./steps/registry.js";
import { buildRegistryTools, wrapToolsWithEmit } from "./agent-tools.js";
import type { JobUpdatesRead } from "./jobs.js";
import { liveStrip } from "./apps/jamie/src/lib/jobs.js";
import { bindPrincipal } from "./runner.js";
import { z } from "zod";
import listPeers from "./steps/lib/strut/list-peers.js";
import runWorkflowStep from "./steps/lib/strut/run-workflow.js";
import {
  checkPeer,
  launchOnPeer,
  listPeerWorkflows,
  parsePeersEnv,
  peerIdProblem,
  peerStore,
  peersCapability,
  readPeerWorkflow,
  tailPeerRun,
  type PeerFetch,
  type PeerFetchInit,
} from "./peers.js";

// ── helpers: a fake peer over an SSE body ─────────────────────────────────

const enc = new TextEncoder();

const sseEvent = (e: unknown) => `data: ${JSON.stringify(e)}\n\n`;
const sseDone = (r: unknown) => `event: done\ndata: ${JSON.stringify(r)}\n\n`;

/** A streamed response of the given chunks. With `hang`, it never closes
 *  by itself and errors when the request's signal aborts — what a real
 *  fetch does to a read in flight. */
function sseResponse(chunks: string[], opts: { hang?: boolean; signal?: AbortSignal } = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const ch of chunks) controller.enqueue(enc.encode(ch));
      if (!opts.hang) controller.close();
      else {
        opts.signal?.addEventListener("abort", () => {
          const e = new Error("aborted");
          e.name = "AbortError";
          controller.error(e);
        });
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const noSleep = async () => {};

function capabilityOver(fetchImpl: PeerFetch) {
  const store = peerStore(new MemorySecretStore());
  const ready = store.set({ id: "cloud", baseUrl: "http://cloud.test", token: "tok-cloud" });
  const cap = peersCapability(store, fetchImpl);
  return { store, cap, ready };
}

// ── the record ────────────────────────────────────────────────────────────

describe("peer records", () => {
  it("stores, lists without the token, and deletes", async () => {
    const secrets = new MemorySecretStore();
    const store = peerStore(secrets);
    await store.set({ id: "acme-web", baseUrl: "https://acme.example:3355/lab/", token: "swarm-key", label: "Acme web" });
    await store.set({ id: "Beta_1", baseUrl: "http://beta.local", token: "k2" });

    const got = await store.get("acme-web");
    assert.deepEqual(got, { id: "acme-web", baseUrl: "https://acme.example:3355/lab", token: "swarm-key", label: "Acme web" });

    const listed = await store.list();
    assert.deepEqual(listed, [
      { id: "acme-web", baseUrl: "https://acme.example:3355/lab", token: true, label: "Acme web" },
      { id: "Beta_1", baseUrl: "http://beta.local", token: true },
    ]);
    assert.ok(!JSON.stringify(listed).includes("swarm-key"));
    // Never in the secret store's own listing by a readable name either.
    assert.ok((await secrets.list()).every((s) => s.name.startsWith("P_")));

    assert.equal(await store.delete("acme-web"), true);
    assert.equal(await store.delete("acme-web"), false);
    assert.equal(await store.get("acme-web"), undefined);
    assert.equal(await store.get("../x"), undefined);
  });

  it("refuses a bad id, url or token", async () => {
    const store = peerStore(new MemorySecretStore());
    await assert.rejects(store.set({ id: "-lead", baseUrl: "http://x", token: "t" }), /peer id/);
    await assert.rejects(store.set({ id: "a/b", baseUrl: "http://x", token: "t" }), /peer id/);
    await assert.rejects(store.set({ id: "ok", baseUrl: "ftp://x", token: "t" }), /http\(s\)/);
    await assert.rejects(store.set({ id: "ok", baseUrl: "http://x", token: "" }), /token must be a non-empty string/);
    // No token at all is a record only people hold their own for.
    await store.set({ id: "ok", baseUrl: "http://x" });
    assert.deepEqual(await store.get("ok"), { id: "ok", baseUrl: "http://x" });
    assert.equal(peerIdProblem("a".repeat(64)), null);
    assert.match(peerIdProblem("a".repeat(65)) ?? "", /at most 64/);
    assert.match(peerIdProblem("") ?? "", /empty/);
  });

  it("a person's own token sits beside the box's: reached before it, removed alone, and gone with the record", async () => {
    const secrets = new MemorySecretStore();
    const store = peerStore(secrets);
    assert.equal(await store.setPerson("cloud", "alice", "alice-tok"), false, "no record on file");
    await store.set({ id: "cloud", baseUrl: "http://cloud", token: "box-tok" });
    // An id whose hex starts the same: its people are its own.
    await store.set({ id: "cloudy", baseUrl: "http://cloudy" });
    assert.equal(await store.setPerson("cloud", "alice", "alice-tok"), true);
    assert.equal(await store.setPerson("cloudy", "bob", "bob-tok"), true);

    assert.equal((await store.reach("cloud", "alice"))?.token, "alice-tok");
    assert.equal((await store.reach("cloud", "bob"))?.token, "box-tok");
    assert.equal((await store.reach("cloud"))?.token, "box-tok");
    assert.equal(await store.reach("cloudy", "alice"), undefined, "neither token: not there for alice");
    assert.equal((await store.reach("cloudy", "bob"))?.token, "bob-tok");
    assert.equal(await store.reach("cloudy"), undefined, "no box token: not there for nobody");
    assert.equal((await store.get("cloud"))?.token, "box-tok", "the record holds the box's, never a person's");
    assert.deepEqual((await store.reachable("bob")).map((p) => p.id), ["cloud", "cloudy"]);
    assert.deepEqual((await store.reachable("alice")).map((p) => p.id), ["cloud"]);
    assert.deepEqual((await store.reachable()).map((p) => p.id), ["cloud"]);
    assert.deepEqual(await store.list(), [
      { id: "cloud", baseUrl: "http://cloud", token: true },
      { id: "cloudy", baseUrl: "http://cloudy" },
    ]);
    assert.ok((await secrets.list()).every((s) => /^[PT]_[0-9a-f_]+$/.test(s.name)), "no readable name in the file either");

    // Putting the record again replaces it and the box's token, never the people's.
    await store.set({ id: "cloud", baseUrl: "http://cloud2" });
    assert.deepEqual(await store.reach("cloud", "alice"), { id: "cloud", baseUrl: "http://cloud2", token: "alice-tok" });
    assert.equal(await store.reach("cloud", "bob"), undefined, "the box's token went with the put that left it out");

    assert.equal(await store.deletePerson("cloud", "alice"), true);
    assert.equal(await store.deletePerson("cloud", "alice"), false);
    assert.equal(await store.reach("cloud", "alice"), undefined);

    // The record's people go with it: an id put again for another box never carries them there.
    await store.setPerson("cloud", "alice", "alice-tok");
    assert.equal(await store.delete("cloud"), true);
    await store.set({ id: "cloud", baseUrl: "http://elsewhere" });
    assert.equal(await store.reach("cloud", "alice"), undefined);
    assert.equal((await store.reach("cloudy", "bob"))?.token, "bob-tok", "another record's people are untouched");
  });

  it("the file store keeps them encrypted beside secrets.json", async () => {
    const dir = join(tmpdir(), `strut-peers-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    try {
      const store = peerStore(new FileSecretStore(dir, "peers.json"));
      await store.set({ id: "cloud", baseUrl: "http://cloud", token: "sekrit-token" });
      const { readFile } = await import("node:fs/promises");
      const raw = await readFile(join(dir, "peers.json"), "utf-8");
      assert.ok(!raw.includes("sekrit-token"), "token is not on disk in the clear");
      assert.ok(!raw.includes("http://cloud"), "the record is encrypted whole");
      const again = peerStore(new FileSecretStore(dir, "peers.json"));
      assert.equal((await again.get("cloud"))?.token, "sekrit-token");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a record stored under another STRUT_SECRET_KEY is not there: the rest are listed, and it can be put again or deleted", async () => {
    const dir = join(tmpdir(), `strut-peers-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const saved = process.env["STRUT_SECRET_KEY"];
    const openWith = (key: string) => {
      process.env["STRUT_SECRET_KEY"] = key;
      return peerStore(new FileSecretStore(dir, "peers.json"));
    };
    try {
      const before = openWith("key-one");
      await before.set({ id: "dev", baseUrl: "http://dev", token: "old" });
      await before.set({ id: "gone", baseUrl: "http://gone", token: "old" });

      const store = openWith("key-two");
      assert.deepEqual(await store.list(), []);
      assert.equal(await store.get("dev"), undefined);
      assert.equal(await store.reach("dev"), undefined);

      await store.set({ id: "dev", baseUrl: "http://dev", token: "new" });
      assert.deepEqual((await store.list()).map((p) => p.id), ["dev"]);
      assert.equal((await store.reach("dev"))?.token, "new");
      assert.equal(await store.delete("gone"), true);
    } finally {
      if (saved === undefined) delete process.env["STRUT_SECRET_KEY"];
      else process.env["STRUT_SECRET_KEY"] = saved;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses STRUT_PEERS", () => {
    assert.deepEqual(parsePeersEnv(undefined), []);
    assert.deepEqual(parsePeersEnv("  "), []);
    assert.deepEqual(parsePeersEnv('[{"id":"a","baseUrl":"http://a/","token":"t","label":"A"}]'), [
      { id: "a", baseUrl: "http://a", token: "t", label: "A" },
    ]);
    assert.throws(() => parsePeersEnv("{"), /not JSON/);
    assert.throws(() => parsePeersEnv('{"id":"a"}'), /JSON array/);
    assert.deepEqual(parsePeersEnv('[{"id":"a","baseUrl":"http://a"}]'), [{ id: "a", baseUrl: "http://a" }]);
    assert.throws(() => parsePeersEnv('[{"id":"a","baseUrl":"http://a","token":""}]'), /STRUT_PEERS\[0\]: token/);
  });
});

// ── the capability ────────────────────────────────────────────────────────

describe("the peers capability", () => {
  it("names a peer and injects its token; an unknown id is peer_unknown", async () => {
    const calls: Array<{ url: string; init?: PeerFetchInit }> = [];
    const { cap, ready } = capabilityOver(async (url, init) => {
      calls.push({ url, init });
      return json({ ok: true });
    });
    await ready;
    const res = await cap.fetch("cloud", "/workflows", { headers: { accept: "application/json" } });
    assert.equal(res.status, 200);
    assert.equal(calls[0]!.url, "http://cloud.test/workflows");
    assert.deepEqual(calls[0]!.init?.headers, { accept: "application/json", authorization: "Bearer tok-cloud" });
    await assert.rejects(cap.fetch("nope", "/workflows"), /peer_unknown: no peer "nope" — the peers on file: cloud/);
    assert.deepEqual(await cap.list(), [{ id: "cloud", baseUrl: "http://cloud.test" }]);
  });

  it("bound to a person: their own token, else the box's; with neither the peer is not there for them", async () => {
    const sent: string[] = [];
    const { store, cap, ready } = capabilityOver(async (_url, init) => {
      sent.push(init?.headers?.["authorization"] ?? "");
      return json({});
    });
    await ready;
    await store.set({ id: "solo", baseUrl: "http://solo.test" });
    await store.setPerson("cloud", "alice", "tok-alice");
    await store.setPerson("solo", "alice", "tok-alice-solo");
    const alice = cap.forPrincipal!("alice");
    const bob = cap.forPrincipal!("bob");
    await alice.fetch("cloud", "/x");
    await bob.fetch("cloud", "/x");
    await cap.fetch("cloud", "/x");
    await alice.fetch("solo", "/x");
    assert.deepEqual(sent, ["Bearer tok-alice", "Bearer tok-cloud", "Bearer tok-cloud", "Bearer tok-alice-solo"]);
    await assert.rejects(bob.fetch("solo", "/x"), /^Error: peer_unknown: no peer "solo" — the peers on file: cloud$/);
    await assert.rejects(cap.fetch("solo", "/x"), /^Error: peer_unknown: no peer "solo" — the peers on file: cloud$/);
    assert.deepEqual(await alice.list(), [
      { id: "cloud", baseUrl: "http://cloud.test" },
      { id: "solo", baseUrl: "http://solo.test" },
    ], "never which token");
    assert.deepEqual(await bob.list(), [{ id: "cloud", baseUrl: "http://cloud.test" }]);
    // Re-binding replaces the person, as `secrets` does.
    await alice.forPrincipal!("bob").fetch("cloud", "/x");
    assert.equal(sent.at(-1), "Bearer tok-cloud");
    // A run's bag is bound to its principal (runner.ts), and with none it is the box's.
    await bindPrincipal({ peers: cap }, "alice").peers.fetch("cloud", "/x");
    assert.equal(sent.at(-1), "Bearer tok-alice");
    assert.equal(bindPrincipal({ peers: cap }, undefined).peers, cap);
  });

  it("strut/list-peers shows what each peer holds, never a token or URL", async () => {
    const { store, cap, ready } = capabilityOver(async () => json({}));
    await ready;
    await store.set({ id: "apps", baseUrl: "http://apps", token: "t", label: "Apps", repos: ["https://github.com/a/b"] });
    const out = await listPeers.run({}, { services: { peers: cap } } as never);
    assert.deepEqual(out, {
      peers: [
        { id: "apps", label: "Apps", repos: ["https://github.com/a/b"] },
        { id: "cloud" },
      ],
    });
    await assert.rejects(listPeers.run({}, { services: {} } as never), /needs the peers capability/);
  });

  it("strut/list-peers includes self when set and omits it when not", async () => {
    const { store, cap, ready } = capabilityOver(async () => json({}));
    await ready;
    assert.ok(!("self" in ((await listPeers.run({}, { services: { peers: cap } } as never)) as object)));
    await store.setSelf({ id: "me", repos: ["https://github.com/a/mine"] });
    const out = await listPeers.run({}, { services: { peers: cap } } as never);
    assert.deepEqual(out, { self: { id: "me", repos: ["https://github.com/a/mine"] }, peers: [{ id: "cloud" }] });
    assert.deepEqual(await cap.list(), [{ id: "cloud", baseUrl: "http://cloud.test" }]);
  });
});

// ── the client ────────────────────────────────────────────────────────────

describe("launchOnPeer", () => {
  it("POSTs the launch body with the actor and returns the handle", async () => {
    let seen: { url: string; init?: PeerFetchInit } | undefined;
    const { cap, ready } = capabilityOver(async (url, init) => {
      seen = { url, init };
      return json({ runId: "r1" }, 202);
    });
    await ready;
    const h = await launchOnPeer(cap, { peer: "cloud", workflow: "echo", version: "v2", input: { a: 1 }, params: { p: 2 }, job: "j1", actor: "alice-1" });
    assert.deepEqual(h, { peer: "cloud", workflow: "echo", runId: "r1" });
    assert.equal(seen!.url, "http://cloud.test/workflows/echo/v2/run");
    assert.equal(seen!.init?.method, "POST");
    assert.equal(seen!.init?.headers?.["x-strut-actor"], "alice-1");
    assert.deepEqual(JSON.parse(seen!.init?.body ?? ""), { input: { a: 1 }, params: { p: 2 }, job: "j1" });
  });

  it("an input or params a model handed as a JSON string is sent as the object", async () => {
    let body: unknown;
    const { cap, ready } = capabilityOver(async (_url, init) => {
      body = JSON.parse(init?.body ?? "");
      return json({ runId: "r1" }, 202);
    });
    await ready;
    await launchOnPeer(cap, { peer: "cloud", workflow: "explore", input: '{"prompt":"how?","repos":["a"]}', params: ' {"p":2}' });
    assert.deepEqual(body, { input: { prompt: "how?", repos: ["a"] }, params: { p: 2 } });
  });

  it("room: true asks the peer for the person's room there, for the run's callbacks and its jobs' (plans/chained-orchestrators.md §3)", async () => {
    let body: unknown;
    const { cap, ready } = capabilityOver(async (_url, init) => {
      body = JSON.parse(init?.body ?? "");
      return json({ runId: "r1" }, 202);
    });
    await ready;
    await launchOnPeer(cap, { peer: "cloud", workflow: "orchestrator", input: { prompt: "hi", session: "tom-1/cloud" }, room: true });
    assert.deepEqual(body, { input: { prompt: "hi", session: "tom-1/cloud" }, callback: { room: true }, jobCallback: { room: true } });
  });

  it("a refusal throws with the peer's message", async () => {
    const { cap, ready } = capabilityOver(async () => json({ error: "job_busy: job j1 is held by run 5" }, 409));
    await ready;
    await assert.rejects(launchOnPeer(cap, { peer: "cloud", workflow: "echo" }), /refused POST \/workflows\/echo\/run \(409\): job_busy: job j1 is held by run 5/);
  });
});

describe("tailPeerRun", () => {
  const events: RunEvent[] = ["run.start", "step.start", "step.end", "run.end"].map((type, i) => ({
    ts: `t${i}`,
    runId: "r1",
    path: "wf",
    type: type as RunEvent["type"],
  }));
  const result = { runId: "r1", status: "success" as const, output: 42 };
  const handle = { peer: "cloud", workflow: "wf", runId: "r1" };

  it("reattaches after a drop with ?skip=<events read>, delivering each event once", async () => {
    const skips: number[] = [];
    const { cap, ready } = capabilityOver(async (url) => {
      const skip = Number(new URL(url).searchParams.get("skip"));
      skips.push(skip);
      const rest = events.slice(skip);
      // The first attachment is cut after two events, no `done`.
      if (skips.length === 1) return sseResponse(rest.slice(0, 2).map(sseEvent));
      return sseResponse([...rest.map(sseEvent), sseDone(result)]);
    });
    await ready;
    const got: string[] = [];
    const res = await tailPeerRun(cap, handle, { onEvent: (e) => got.push(e.type), sleep: noSleep });
    assert.deepEqual(res, result);
    assert.deepEqual(skips, [0, 2]);
    assert.deepEqual(got, ["run.start", "step.start", "step.end", "run.end"]);
  });

  it("retries a connection fault and a 5xx, then gives up as peer_unreachable", async () => {
    let n = 0;
    const { cap, ready } = capabilityOver(async () => {
      n += 1;
      if (n === 1) throw new Error("ECONNREFUSED");
      if (n === 2) return new Response("bad gateway", { status: 502 });
      return sseResponse([sseDone(result)]);
    });
    await ready;
    assert.deepEqual(await tailPeerRun(cap, handle, { sleep: noSleep }), result);
    assert.equal(n, 3);

    const { cap: dead, ready: ready2 } = capabilityOver(async () => {
      throw new Error("ECONNREFUSED");
    });
    await ready2;
    await assert.rejects(tailPeerRun(dead, handle, { sleep: noSleep, maxAttempts: 3 }), /peer_unreachable: .* after 3 attempts: ECONNREFUSED/);
  });

  it("a `done` that says stale is retried, then peer_run_stale; a summary-less done reattaches", async () => {
    // The peer's run died with its process and nobody resumed it: its tail
    // closes with `done { status: "stale" }` instead of hanging (TailOpts.live).
    let n = 0;
    const { cap, ready } = capabilityOver(async () => {
      n += 1;
      return sseResponse([sseDone({ runId: "r1", status: "stale" })]);
    });
    await ready;
    await assert.rejects(tailPeerRun(cap, handle, { sleep: noSleep, maxAttempts: 3 }), /peer_run_stale: run r1 on peer "cloud" has no live process there and was not resumed \(3 checks\)/);
    assert.equal(n, 3);

    // A peer mid-boot resumes its runs after it starts serving: stale, then live.
    let m = 0;
    const { cap: boot, ready: ready2 } = capabilityOver(async () => {
      m += 1;
      if (m < 3) return sseResponse([sseDone({ runId: "r1", status: "stale" })]);
      return sseResponse([...events.map(sseEvent), sseDone(result)]);
    });
    await ready2;
    assert.deepEqual(await tailPeerRun(boot, handle, { sleep: noSleep }), result);

    // The terminal event read before its summary was written: `done` names
    // the live state — reattach, and the next `done` has the result.
    let k = 0;
    const { cap: racy, ready: ready3 } = capabilityOver(async () => {
      k += 1;
      if (k === 1) return sseResponse([...events.map(sseEvent), sseDone({ runId: "r1", status: "running" })]);
      return sseResponse([sseDone(result)]);
    });
    await ready3;
    const got: string[] = [];
    assert.deepEqual(await tailPeerRun(racy, handle, { sleep: noSleep, onEvent: (e) => got.push(e.type) }), result);
    assert.equal(got.length, 4, "each event once across the reattach");
  });

  it("a 4xx on the stream is a refusal, not a drop", async () => {
    const { cap, ready } = capabilityOver(async () => json({ error: "unauthorized" }, 401));
    await ready;
    await assert.rejects(tailPeerRun(cap, handle, { sleep: noSleep }), /refused GET \/workflows\/wf\/runs\/r1\/stream \(401\): unauthorized/);
  });

  it("an abort while the stream is open rejects with an AbortError", async () => {
    const ac = new AbortController();
    const { cap, ready } = capabilityOver(async (_url, init) => sseResponse([sseEvent(events[0])], { hang: true, signal: init?.signal }));
    await ready;
    const tail = tailPeerRun(cap, handle, { signal: ac.signal, sleep: noSleep });
    setTimeout(() => ac.abort(), 20);
    await assert.rejects(tail, (e: Error) => e.name === "AbortError");
  });
});

describe("the builder's peer reads", () => {
  it("list and read a peer's workflows in the builder's own shapes", async () => {
    const { cap, ready } = capabilityOver(async (url) => {
      const u = new URL(url);
      if (u.pathname === "/workflows") {
        assert.equal(u.searchParams.get("q"), "clip");
        return json([
          { name: "clip-a", activeVersion: "v2", versions: ["v1", "v2"], description: "A", category: "media", lastRunAt: 1 },
          { name: "clip-b", activeVersion: "v1", versions: ["v1"] },
          { name: "clip-c", activeVersion: "v1", versions: ["v1"] },
        ]);
      }
      if (u.pathname === "/workflows/clip-a") return json({ active: "v2", versions: { v1: {}, v2: { description: "A" } }, publisher: "yaml" });
      if (u.pathname === "/workflows/clip-a/v2") return new Response("name: clip-a\nsteps: []\n", { headers: { "content-type": "text/yaml" } });
      if (u.pathname === "/workflows/clip-a/v9") return json({ error: "nope" }, 404);
      if (u.pathname === "/workflows/gone") return json({ error: "nope" }, 404);
      return json({ error: `unexpected ${u.pathname}` }, 500);
    });
    await ready;
    const list = await listPeerWorkflows(cap, "cloud", "clip", 2);
    assert.deepEqual(list, {
      peer: "cloud",
      workflows: [
        { name: "clip-a", activeVersion: "v2", description: "A", category: "media" },
        { name: "clip-b", activeVersion: "v1" },
      ],
      total: 3,
      hint: 'Showing 2 of 3 workflows on peer "cloud" — pass query (keywords) or raise limit.',
    });
    assert.deepEqual(await readPeerWorkflow(cap, "cloud", "clip-a"), {
      peer: "cloud",
      name: "clip-a",
      version: "v2",
      activeVersion: "v2",
      versions: ["v1", "v2"],
      description: "A",
      publisher: "yaml",
      yaml: "name: clip-a\nsteps: []\n",
    });
    assert.match((await readPeerWorkflow(cap, "cloud", "clip-a", "v9")).error ?? "", /Version "v9" not found .* Available: v1, v2/);
    assert.match((await readPeerWorkflow(cap, "cloud", "gone")).error ?? "", /not found on peer "cloud"/);
  });
});

// ── the routes ────────────────────────────────────────────────────────────

describe("/peers routes", () => {
  let dir: string;
  let savedEnv: string | undefined;
  let savedSelf: string | undefined;
  beforeEach(async () => {
    dir = join(tmpdir(), `strut-peers-routes-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    savedEnv = process.env["STRUT_PEERS"];
    delete process.env["STRUT_PEERS"];
    savedSelf = process.env["STRUT_SELF"];
    delete process.env["STRUT_SELF"];
  });
  afterEach(async () => {
    if (savedEnv === undefined) delete process.env["STRUT_PEERS"];
    else process.env["STRUT_PEERS"] = savedEnv;
    if (savedSelf === undefined) delete process.env["STRUT_SELF"];
    else process.env["STRUT_SELF"] = savedSelf;
    await rm(dir, { recursive: true, force: true });
  });
  const boot = (peers?: Parameters<typeof createStrut>[0]["peers"]) =>
    createStrut({ workspace: new WorkspaceManager(dir), store: new MemoryRunStore(), serveUi: false, enableChat: false, scheduler: false, ...(peers ? { peers } : {}) });
  const put = (strut: Strut, id: string, body: unknown) =>
    strut.app.request(`/peers/${id}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("PUT validates, GET lists without tokens, DELETE removes", async () => {
    const strut = await boot();
    assert.equal((await put(strut, "acme-web", { baseUrl: "http://acme/", token: "k1", label: "Acme" })).status, 200);
    assert.equal((await put(strut, "-bad", { baseUrl: "http://x", token: "k" })).status, 400);
    assert.equal((await put(strut, "ok", { baseUrl: "nota url", token: "k" })).status, 400);
    assert.equal((await put(strut, "ok", { baseUrl: "http://x", token: "" })).status, 400);
    assert.match(((await (await put(strut, "ok", { baseUrl: "http://x", token: "" })).json()) as { error: string }).error, /token/);
    // No box token: a record only people hold their own tokens for.
    assert.deepEqual(await (await put(strut, "solo", { baseUrl: "http://solo" })).json(), { ok: true, id: "solo", baseUrl: "http://solo" });

    const list = await strut.app.request("/peers");
    assert.equal(list.status, 200);
    const text = await list.text();
    assert.deepEqual(JSON.parse(text), {
      peers: [
        { id: "acme-web", baseUrl: "http://acme", token: true, label: "Acme" },
        { id: "solo", baseUrl: "http://solo" },
      ],
    });
    assert.ok(!text.includes("k1"));

    assert.equal((await strut.app.request("/peers/acme-web", { method: "DELETE" })).status, 200);
    assert.equal((await strut.app.request("/peers/acme-web", { method: "DELETE" })).status, 404);
    assert.equal((await strut.app.request("/peers/-bad", { method: "DELETE" })).status, 400);
    assert.equal((await strut.app.request("/peers/solo", { method: "DELETE" })).status, 200);
    assert.deepEqual(await (await strut.app.request("/peers")).json(), { peers: [] });
  });

  it("keeps what the host says a peer holds: description and repos", async () => {
    const strut = await boot();
    const res = await put(strut, "sphinx-apps", {
      baseUrl: "http://apps",
      token: "k",
      label: "Sphinx Apps",
      description: "The Sphinx mobile and desktop apps",
      repos: ["https://github.com/stakwork/sphinx-kotlin"],
    });
    assert.deepEqual(await res.json(), {
      ok: true,
      id: "sphinx-apps",
      baseUrl: "http://apps",
      token: true,
      label: "Sphinx Apps",
      description: "The Sphinx mobile and desktop apps",
      repos: ["https://github.com/stakwork/sphinx-kotlin"],
    });
    assert.equal((await put(strut, "x", { baseUrl: "http://x", token: "k", repos: "nope" })).status, 400);
    assert.equal((await put(strut, "x", { baseUrl: "http://x", token: "k", description: 3 })).status, 400);
    const { peers } = (await (await strut.app.request("/peers")).json()) as { peers: unknown[] };
    assert.deepEqual(peers, [
      {
        id: "sphinx-apps",
        baseUrl: "http://apps",
        token: true,
        label: "Sphinx Apps",
        description: "The Sphinx mobile and desktop apps",
        repos: ["https://github.com/stakwork/sphinx-kotlin"],
      },
    ]);
  });

  it("seeds from the option and from STRUT_PEERS; a bad env fails the boot", async () => {
    process.env["STRUT_PEERS"] = JSON.stringify([{ id: "env-peer", baseUrl: "http://env", token: "e" }]);
    const strut = await boot([{ id: "opt-peer", baseUrl: "http://opt", token: "o", label: "Opt" }]);
    assert.deepEqual(await (await strut.app.request("/peers")).json(), {
      peers: [
        { id: "env-peer", baseUrl: "http://env", token: true },
        { id: "opt-peer", baseUrl: "http://opt", token: true, label: "Opt" },
      ],
    });
    process.env["STRUT_PEERS"] = "[{}]";
    await assert.rejects(boot(), /STRUT_PEERS\[0\]: peer id is empty/);
  });
});

describe("/self routes", () => {
  let dir: string;
  let savedSelf: string | undefined;
  beforeEach(async () => {
    dir = join(tmpdir(), `strut-self-routes-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    savedSelf = process.env["STRUT_SELF"];
    delete process.env["STRUT_SELF"];
  });
  afterEach(async () => {
    if (savedSelf === undefined) delete process.env["STRUT_SELF"];
    else process.env["STRUT_SELF"] = savedSelf;
    await rm(dir, { recursive: true, force: true });
  });
  const boot = (self?: Parameters<typeof createStrut>[0]["self"]) =>
    createStrut({ workspace: new WorkspaceManager(dir), store: new MemoryRunStore(), serveUi: false, enableChat: false, scheduler: false, ...(self ? { self } : {}) });
  const put = (strut: Strut, body: unknown) =>
    strut.app.request("/self", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("PUT/GET/DELETE round trip; 400 on bad input; never in /peers", async () => {
    const strut = await boot();
    assert.deepEqual(await (await strut.app.request("/self")).json(), { self: null });
    assert.equal((await strut.app.request("/self", { method: "DELETE" })).status, 404);
    const body = { id: "me", label: "Me", description: "My code", repos: ["https://github.com/a/b"] };
    assert.deepEqual(await (await put(strut, body)).json(), { ok: true, ...body });
    assert.equal((await put(strut, { repos: "nope" })).status, 400);
    assert.equal((await put(strut, { description: 3 })).status, 400);
    assert.equal((await put(strut, { id: "-bad" })).status, 400);
    assert.deepEqual(await (await strut.app.request("/self")).json(), { self: body });
    assert.deepEqual(await (await strut.app.request("/peers")).json(), { peers: [] });
    assert.equal((await strut.app.request("/self", { method: "DELETE" })).status, 200);
    assert.deepEqual(await (await strut.app.request("/self")).json(), { self: null });
  });

  it("seeds from STRUT_SELF and the option (option wins); a bad env fails the boot", async () => {
    process.env["STRUT_SELF"] = JSON.stringify({ label: "Env", repos: ["https://github.com/e/e"] });
    let strut = await boot();
    assert.deepEqual(await (await strut.app.request("/self")).json(), { self: { label: "Env", repos: ["https://github.com/e/e"] } });
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    strut = await boot({ label: "Opt" });
    assert.deepEqual(await (await strut.app.request("/self")).json(), { self: { label: "Opt" } });
    process.env["STRUT_SELF"] = "{nope";
    await assert.rejects(boot(), /STRUT_SELF is not JSON/);
    process.env["STRUT_SELF"] = JSON.stringify({ repos: [1] });
    await assert.rejects(boot(), /STRUT_SELF repos must be an array of strings/);
  });
});

// ── two struts: the step over real HTTP ───────────────────────────────────

describe("strut/run-workflow across two struts", () => {
  const KEY = "peer-test-key";
  let dirs: string[];
  let peer: Strut;
  let caller: Strut;
  let savedKey: string | undefined;
  const auth = { authorization: `Bearer ${KEY}` };

  // What the peer's stand-in `builder` lists as made (plans/builder-job.md
  // §3): files in ITS job's directory, a link, and one deliverable it got
  // from a third strut, tagged already.
  const PEER_ARTIFACTS = [
    { id: "plan", title: "Plan", path: "plan.md" },
    { id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/acme/web/pull/7" },
    { id: "far", title: "Far", path: "x.md", peer: "third", job: "j3" },
    "not an entry",
  ];
  /** The same list as the caller's step returns it: tagged with the peer
   *  and the job its files are under THERE — the third strut's entry
   *  re-tagged as the next hop, `via` the third, its job kept
   *  (plans/chained-orchestrators.md §5). */
  const tagged = (job: string) => [
    { id: "plan", title: "Plan", path: "plan.md", peer: "cloud", job },
    { id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/acme/web/pull/7", peer: "cloud", job },
    { id: "far", title: "Far", path: "x.md", peer: "cloud", via: "third", job: "j3" },
    "not an entry",
  ];

  // Gates a peer run waits at (`test/gate { name }`), opened by the test:
  // what holds a build mid-way while the caller is read.
  let gates: Map<string, { open: () => void; opened: Promise<void> }>;
  /** Set when a test ends: every gate is open from then on, so a run the
   *  test left waiting finishes before the servers close. */
  let gatesOpen = false;
  const gate = (name: string) => {
    let g = gates.get(name);
    if (!g && gatesOpen) return { open: () => {}, opened: Promise.resolve() };
    if (!g) {
      let open!: () => void;
      const opened = new Promise<void>((r) => (open = r));
      gates.set(name, (g = { open, opened }));
    }
    return g;
  };

  beforeEach(async () => {
    savedKey = process.env["STRUT_API_KEY"];
    process.env["STRUT_API_KEY"] = KEY;
    gates = new Map();
    gatesOpen = false;
    dirs = [0, 1].map(() => join(tmpdir(), `strut-peer-e2e-${randomUUID()}`));
    await Promise.all(dirs.map((d) => mkdir(d, { recursive: true })));

    // A step on the peer that touches its graph (the provenance marker),
    // one ref of which the peer itself got from a third strut.
    const touch = defineStep({
      type: "test/touch",
      description: "reports nodes",
      input: z.object({}),
      output: z.any(),
      async run() {
        return withAccessedNodes({ ok: true }, [
          { ref_id: "n1", node_type: "Concept", name: "Billing" },
          { ref_id: "n2", node_type: "Feature", peer: "third" },
        ]);
      },
    });
    // The builder agent's `job/status` calls, as its tool wrapper makes them
    // (`tool:job_status` on the run's log): each of `calls` in order.
    const narrate = defineStep({
      type: "test/narrate",
      description: "calls job/status as an agent's tool",
      input: z.object({ calls: z.array(z.unknown()) }),
      output: z.any(),
      async run(cfg, ctx) {
        const tools = buildRegistryTools(["job/status"], ctx.registry, ctx, (def) => def) as Record<string, any>;
        wrapToolsWithEmit(tools, ctx);
        const out: unknown[] = [];
        for (const [i, call] of cfg.calls.entries()) out.push(await tools["job_status"].execute(call, { toolCallId: `call-${i}` }));
        return out;
      },
    });
    const hold = defineStep({
      type: "test/gate",
      description: "waits until the test opens the gate",
      input: z.object({ name: z.string() }),
      output: z.any(),
      async run(cfg) {
        await gate(cfg.name).opened;
        return { opened: cfg.name };
      },
    });
    peer = await createStrut({
      workspace: new WorkspaceManager(dirs[0]!),
      store: new MemoryRunStore(),
      registry: await createRegistry([touch, narrate, hold]),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      job: false,
      orchestrator: false,
      builder: false,
    });
    // Open to peers (`peer: true`): what the peer key may launch. `touch` is not.
    await peer.workspace.publishWorkflow("echo", "v1", {
      steps: [{ id: "g", type: "log", config: { message: "hi {{ input.name }}" } }],
      peer: true,
    });
    await peer.workspace.publishWorkflow("touch", "v1", {
      steps: [{ id: "t", type: "test/touch" }, { id: "again", type: "test/touch" }],
    });
    await peer.workspace.publishWorkflow("builder", "v1", {
      steps: [{ id: "result", type: "pack", config: { text: "Built hello there.", artifacts: PEER_ARTIFACTS } }],
      peer: true,
    });
    await peer.workspace.publishWorkflow("slow", "v1", {
      steps: [{ id: "many", type: "foreach", config: { items: 200, body: { id: "w", type: "wait", config: { durationMs: 50 } } } }],
      peer: true,
    });
    const port = await peer.listen(0, "127.0.0.1");

    caller = await createStrut({
      workspace: new WorkspaceManager(dirs[1]!),
      store: new MemoryRunStore(),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      peers: [{ id: "cloud", baseUrl: `http://127.0.0.1:${port}`, token: KEY, label: "Cloud" }],
    });
    const far = (config: Record<string, unknown>) => ({ steps: [{ id: "far", type: "strut/run-workflow", config: { peer: "cloud", workflow: "echo", ...config } }] });
    await caller.workspace.publishWorkflow("call", "v1", far({ input: { name: "{{ input.name }}" } }));
    await caller.workspace.publishWorkflow("callslow", "v1", far({ workflow: "slow" }));
    await caller.workspace.publishWorkflow("nowait", "v1", far({ input: { name: "later" }, wait: false }));
    await caller.workspace.publishWorkflow("withjob", "v1", far({ input: { name: "j" }, job: "job-on-peer" }));
    await caller.workspace.publishWorkflow("nopeer", "v1", far({ peer: "nope" }));
    await caller.workspace.publishWorkflow("missing", "v1", far({ workflow: "nope" }));
    await caller.workspace.publishWorkflow("calltouch", "v1", far({ workflow: "touch" }));
    await caller.workspace.publishWorkflow("callarts", "v1", far({ workflow: "builder", input: { prompt: "p" }, job: "job-on-peer" }));
  });

  afterEach(async () => {
    gatesOpen = true;
    for (const g of gates.values()) g.open();
    // A run a failed test left at a gate ends before the servers close: else
    // the caller's tail retries a closed peer for minutes.
    for (let i = 0; gates.size && caller && i < 200; i++) {
      const active = (await (await caller.app.request("/runs/active", { headers: auth })).json()) as unknown[];
      if (active.length === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    await caller?.close();
    await peer?.close();
    if (savedKey === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = savedKey;
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
  });

  const launch = async (wf: string, body: Record<string, unknown>, actor?: string): Promise<string> => {
    const res = await caller.app.request(`/workflows/${wf}/run`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", ...(actor ? { "x-strut-actor": actor } : {}) },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    assert.equal(res.status, 202, text);
    return (JSON.parse(text) as { runId: string }).runId;
  };
  const settled = async (strut: Strut, wf: string, runId: string, ms = 15_000): Promise<RunSummary> => {
    const until = Date.now() + ms;
    for (;;) {
      const s = await strut.store.getRunSummary(wf, runId);
      if (s) return s;
      if (Date.now() > until) throw new Error(`run ${wf}/${runId} did not settle in ${ms}ms`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  type Far = { peer: string; workflow: string; runId: string; status: string; output?: unknown; error?: { message: string }; durationMs?: number };

  it("runs the workflow on the peer as the caller's principal and returns its result", async () => {
    const runId = await launch("call", { input: { name: "x" } }, "alice-1");
    const summary = await settled(caller, "call", runId);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    const far = summary.output as Far;
    assert.equal(far.peer, "cloud");
    assert.equal(far.workflow, "echo");
    assert.equal(far.status, "success");
    assert.equal(far.output, "hi x");
    assert.ok(typeof far.durationMs === "number");

    const theirs = await settled(peer, "echo", far.runId);
    assert.equal(theirs.status, "success");
    assert.deepEqual(theirs.input, { name: "x" });
    assert.equal(theirs.actor, "alice-1", "the caller's principal is the peer run's actor");
    assert.equal(theirs.principal, "alice-1");
    assert.equal(theirs.job, undefined);
  });

  it("the peer's STRUT_PEER_KEY is enough: launch as the principal, follow, cancel its own run", async () => {
    const saved = process.env["STRUT_PEER_KEY"];
    process.env["STRUT_PEER_KEY"] = "peer-scoped-key";
    try {
      const { peers } = (await (await caller.app.request("/peers", { headers: auth })).json()) as { peers: Array<{ baseUrl: string }> };
      const put = await caller.app.request("/peers/cloud", {
        method: "PUT",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: peers[0]!.baseUrl, token: "peer-scoped-key" }),
      });
      assert.equal(put.status, 200);

      const far = (await settled(caller, "call", await launch("call", { input: { name: "p" } }, "alice-1"))).output as Far;
      assert.equal(far.output, "hi p");
      const start = (await peer.store.getRunEvents("echo", far.runId)).find((e) => e.type === "run.start")!;
      assert.equal(start.origin, "peer");
      assert.equal(start.actor, "alice-1", "the forwarded principal is honored with the peer key");

      // On the peer key the peer keeps the job as `peer/<job>`, and the
      // deliverables are tagged with the job as the PEER holds it.
      const arts = (await settled(caller, "callarts", await launch("callarts", { input: {} }))).output as Far;
      assert.equal((await settled(peer, "builder", arts.runId)).job, "peer/job-on-peer");
      assert.deepEqual((arts.output as { artifacts: unknown }).artifacts, tagged("peer/job-on-peer"));

      // A workflow that does not say `peer: true` is refused, and the step
      // fails with the peer's word for it.
      const refused = await settled(caller, "calltouch", await launch("calltouch", { input: {} }));
      assert.equal(refused.status, "error");
      assert.match(refused.error?.message ?? "", /not open to peers/);

      const runId = await launch("callslow", { input: {} });
      let peerRun: { workflow: string; runId: string } | undefined;
      for (let i = 0; i < 200 && !peerRun; i++) {
        const active = (await (await peer.app.request("/runs/active", { headers: auth })).json()) as Array<{ workflow: string; runId: string }>;
        peerRun = active.find((r) => r.workflow === "slow");
        if (!peerRun) await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(peerRun, "the peer is running `slow`");
      assert.equal((await caller.app.request(`/workflows/callslow/runs/${runId}/cancel`, { method: "POST", headers: auth })).status, 202);
      assert.equal((await settled(caller, "callslow", runId)).status, "cancelled");
      assert.equal((await settled(peer, "slow", peerRun!.runId)).status, "cancelled", "the peer key cancels the run it launched");
    } finally {
      if (saved === undefined) delete process.env["STRUT_PEER_KEY"];
      else process.env["STRUT_PEER_KEY"] = saved;
    }
  });

  it("`job` reaches the peer only when the step names one — never the caller's own", async () => {
    const runId = await launch("call", { input: { name: "x" }, job: "callers-job" });
    const far = (await settled(caller, "call", runId)).output as Far;
    assert.equal((await settled(peer, "echo", far.runId)).job, undefined, "the caller's job is not forwarded");

    const runId2 = await launch("withjob", { input: {}, job: "callers-job" });
    const far2 = (await settled(caller, "withjob", runId2)).output as Far;
    assert.equal(far2.status, "success");
    assert.equal((await settled(peer, "echo", far2.runId)).job, "job-on-peer");
  });

  it("wait: false returns the handle at once and the peer's run goes on", async () => {
    const runId = await launch("nowait", { input: {} });
    const far = (await settled(caller, "nowait", runId)).output as Far;
    assert.equal(far.status, "running");
    assert.equal(far.peer, "cloud");
    assert.ok(far.runId);
    const theirs = await settled(peer, "echo", far.runId);
    assert.equal(theirs.status, "success");
    assert.equal(theirs.output, "hi later");
  });

  it("cancelling the caller's run cancels the peer's", async () => {
    const runId = await launch("callslow", { input: {} });
    // Wait until the peer is executing it.
    let peerRun: { workflow: string; runId: string } | undefined;
    for (let i = 0; i < 200 && !peerRun; i++) {
      const active = (await (await peer.app.request("/runs/active", { headers: auth })).json()) as Array<{ workflow: string; runId: string }>;
      peerRun = active.find((r) => r.workflow === "slow");
      if (!peerRun) await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(peerRun, "the peer is running `slow`");
    const cancel = await caller.app.request(`/workflows/callslow/runs/${runId}/cancel`, { method: "POST", headers: auth });
    assert.equal(cancel.status, 202, await cancel.text());

    assert.equal((await settled(caller, "callslow", runId)).status, "cancelled");
    assert.equal((await settled(peer, "slow", peerRun!.runId)).status, "cancelled");
  });

  it("the peer run's nodes land on the step's step.end tagged with the peer, and the launch is journaled", async () => {
    const runId = await launch("calltouch", { input: {} });
    const summary = await settled(caller, "calltouch", runId);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    const far = summary.output as Far;
    const events = await caller.store.getRunEvents("calltouch", runId);

    // Deduplicated across the peer's two steps; a ref the peer itself got
    // from a third strut keeps that tag.
    const end = events.find((e) => e.type === "step.end" && e.path === "calltouch/far")!;
    assert.deepEqual(end.nodes, [
      { ref_id: "n1", node_type: "Concept", name: "Billing", peer: "cloud" },
      { ref_id: "n2", node_type: "Feature", peer: "third" },
    ]);
    assert.ok(!("nodes" in (end.output as object)), "the marker is not in the output");

    // The handle, journaled before the wait: no stepType, so no step counted.
    const launched = events.find((e) => e.type === "step.end" && e.path === "calltouch/far#launch")!;
    assert.ok(launched, "a step.end at <path>#launch");
    assert.equal(launched.stepType, undefined);
    const record = launched.output as { peer: string; workflow: string; runId: string; launchedAt: number };
    assert.deepEqual([record.peer, record.workflow, record.runId], ["cloud", "touch", far.runId]);
    assert.ok(typeof record.launchedAt === "number");
    assert.ok(Date.parse(launched.ts) <= Date.parse(end.ts));
    assert.equal(summary.stepCounts?.["strut/run-workflow"]?.success, 1);
  });

  it("a resumed caller reattaches to the peer's run instead of launching it again", async () => {
    // A finished run on the peer, and a caller log cut off while waiting on
    // it — what a crash of the caller leaves behind — resumed through the
    // same path boot-time auto-resume takes.
    const first = await launch("call", { input: { name: "x" } });
    const theirs = (await settled(caller, "call", first)).output as Far;
    assert.equal((await peer.store.listRuns("echo")).length, 1);

    const stale = "1700000000000";
    const workflowHash = await caller.workspace.getWorkflowHash("call");
    const at = (i: number) => new Date(Date.now() - 10_000 + i).toISOString();
    const ev = (i: number, e: Partial<RunEvent> & { type: RunEvent["type"] }): RunEvent => ({ ts: at(i), runId: stale, path: "call", ...e });
    await caller.store.append("call", stale, ev(0, { type: "run.start", input: { name: "x" }, ...(workflowHash ? { workflowHash } : {}) }));
    await caller.store.append("call", stale, ev(1, { type: "step.start", path: "call/far", stepType: "strut/run-workflow", input: { peer: "cloud", workflow: "echo" } }));
    await caller.store.append("call", stale, ev(2, {
      type: "step.end",
      path: "call/far#launch",
      output: { peer: "cloud", workflow: "echo", runId: theirs.runId, launchedAt: Date.now() - 5000 },
    }));

    const res = await caller.app.request(`/workflows/call/runs/${stale}/resume`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 202, await res.text());
    const summary = await settled(caller, "call", stale);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    const far = summary.output as Far;
    assert.equal(far.runId, theirs.runId, "the SAME run on the peer");
    assert.equal(far.output, "hi x");
    assert.ok((far.durationMs ?? 0) >= 5000, "timed from the original launch");
    assert.equal((await peer.store.listRuns("echo")).length, 1, "nothing was launched again");
  });

  it("the peer output's artifacts come back tagged with the peer and the job they live under there — on a launch and on a reattach", async () => {
    const runId = await launch("callarts", { input: {} });
    const summary = await settled(caller, "callarts", runId);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    const far = summary.output as Far;
    assert.equal((far.output as { text: string }).text, "Built hello there.");
    assert.deepEqual((far.output as { artifacts: unknown }).artifacts, tagged("job-on-peer"));
    const theirs = await settled(peer, "builder", far.runId);
    assert.deepEqual((theirs.output as { artifacts: unknown }).artifacts, PEER_ARTIFACTS, "the peer's own record is untouched");

    // A caller cut off while waiting, resumed: the same run on the peer,
    // tagged the same way.
    const stale = "1700000000001";
    const workflowHash = await caller.workspace.getWorkflowHash("callarts");
    const at = (i: number) => new Date(Date.now() - 10_000 + i).toISOString();
    const ev = (i: number, e: Partial<RunEvent> & { type: RunEvent["type"] }): RunEvent => ({ ts: at(i), runId: stale, path: "callarts", ...e });
    await caller.store.append("callarts", stale, ev(0, { type: "run.start", input: {}, ...(workflowHash ? { workflowHash } : {}) }));
    await caller.store.append("callarts", stale, ev(1, { type: "step.start", path: "callarts/far", stepType: "strut/run-workflow", input: { peer: "cloud", workflow: "builder" } }));
    await caller.store.append("callarts", stale, ev(2, {
      type: "step.end",
      path: "callarts/far#launch",
      output: { peer: "cloud", workflow: "builder", runId: far.runId, launchedAt: Date.now() - 5000 },
    }));
    const res = await caller.app.request(`/workflows/callarts/runs/${stale}/resume`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 202, await res.text());
    const again = (await settled(caller, "callarts", stale)).output as Far;
    assert.equal(again.runId, far.runId, "reattached, not relaunched");
    assert.deepEqual((again.output as { artifacts: unknown }).artifacts, tagged("job-on-peer"));
  });

  it("a local `builder` run that took the `remote` branch: run.end, GET …/artifacts and the job's fold carry the peer's deliverables tagged, never resolved here", async () => {
    const ends: Array<Record<string, any>> = [];
    const host = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        ends.push(JSON.parse(raw));
        res.writeHead(204).end();
      });
    });
    await new Promise<void>((r) => host.listen(0, "127.0.0.1", r));
    try {
      const url = `http://127.0.0.1:${(host.address() as AddressInfo).port}/run-end`;
      const runId = await launch("builder", { job: "build-1", input: { prompt: "Build hello on cloud", peer: "cloud" }, callback: { url } }, "alice-1");
      const summary = await settled(caller, "builder", runId);
      assert.equal(summary.status, "success", JSON.stringify(summary.error));
      let end: Record<string, any> | undefined;
      for (let i = 0; i < 400 && !(end = ends.find((e) => e.runId === runId)); i++) await new Promise((r) => setTimeout(r, 25));
      assert.ok(end, "run.end reached the host");

      // The work ran there, under the same job id (the full key: no `peer/`).
      assert.equal(end.output.peer, "cloud");
      assert.equal(end.output.text, "Built hello there.");
      const remote = (await caller.store.getRunEvents("builder", runId)).find((e) => e.type === "step.end" && e.path === "builder/remote")!;
      assert.equal((await settled(peer, "builder", (remote.output as Far).runId)).job, "build-1");

      // Left as they came: the peer's paths, no url made here, no error.
      const expected = [
        { id: "plan", kind: "markdown", title: "Plan", path: "plan.md", peer: "cloud", job: "build-1" },
        { id: "pr", kind: "pull_request", title: "PR", url: "https://github.com/acme/web/pull/7", peer: "cloud", job: "build-1" },
        { id: "far", kind: "markdown", title: "Far", path: "x.md", peer: "cloud", via: "third", job: "j3" },
      ];
      assert.deepEqual(end.artifacts, expected);
      const listed = (await (await caller.app.request(`/workflows/builder/runs/${runId}/artifacts`, { headers: auth })).json()) as { artifacts: unknown };
      assert.deepEqual(listed.artifacts, expected);

      // The job here folds them as its current deliverables, tagged.
      const view = (await (await caller.app.request("/jobs/build-1", { headers: auth })).json()) as { artifacts: unknown[]; threads: unknown[] };
      assert.deepEqual(view.artifacts, expected.map((a) => ({ ...a, runId })));
      assert.ok(!JSON.stringify(view.threads).includes("not found"), "nor does the thread fold");
    } finally {
      host.close();
    }
  });

  it("a host that gates strut/run-workflow: a workflow step asks and waits for the person's yes, and nothing reaches the peer before it", async () => {
    const dir = join(tmpdir(), `strut-peer-gated-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const { peers } = (await (await caller.app.request("/peers", { headers: auth })).json()) as { peers: Array<{ baseUrl: string }> };
    const gated = await createStrut({
      workspace: new WorkspaceManager(dir),
      serveUi: false,
      enableChat: false,
      scheduler: false,
      autoResume: false,
      wakeDelayMs: 0,
      peers: [{ id: "cloud", baseUrl: peers[0]!.baseUrl, token: KEY, label: "Cloud" }],
      // Peel's delta: the agent's peer tool asks first.
      orchestrator: { approve: ["strut/run-workflow"] },
      job: { approve: ["strut/run-workflow"] },
    });
    type Asked = { id: string; step: string; status: string; title: string; summary?: string; input: { peer: string; workflow: string; input: unknown }; by: { workflow: string; runId: string } };
    const json = { ...auth, "content-type": "application/json" };
    const go = async (wf: string, body: Record<string, unknown>) => {
      const res = await gated.app.request(`/workflows/${wf}/run`, { method: "POST", headers: json, body: JSON.stringify(body) });
      assert.equal(res.status, 202, await res.clone().text());
      const runId = ((await res.json()) as { runId: string }).runId;
      return { runId, summary: await settled(gated, wf, runId) };
    };
    /** The run's summary once it no longer waits (a woken run writes a new one). */
    const ended = async (wf: string, runId: string): Promise<RunSummary> => {
      for (let i = 0; i < 600; i++) {
        const s = await gated.store.getRunSummary(wf, runId);
        if (s && s.status !== "waiting") return s;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`run ${wf}/${runId} still waits`);
    };
    const askedBy = async (runId: string): Promise<Asked> => {
      const { proposals } = (await (await gated.app.request(`/proposals?runId=${runId}`, { headers: auth })).json()) as { proposals: Array<{ id: string }> };
      assert.equal(proposals.length, 1, `one proposal for run ${runId}`);
      return (await (await gated.app.request(`/proposals/${proposals[0]!.id}`, { headers: auth })).json()) as Asked;
    };
    const decide = async (id: string, body: Record<string, unknown>) =>
      (await (await gated.app.request(`/proposals/${id}/decide`, { method: "POST", headers: json, body: JSON.stringify(body) })).json()) as { status: string; result?: { output?: Far; error?: string } };
    try {
      const echoRuns = async () => (await peer.store.listRuns("echo")).length + (await peer.store.listRuns("builder")).length;
      const before = await echoRuns();
      await gated.workspace.publishWorkflow("call", "v1", { steps: [{ id: "far", type: "strut/run-workflow", config: { peer: "cloud", workflow: "echo", input: { name: "{{ input.name }}" } } }] });

      // A workflow step (a scheduled run is one): it asks, and its run waits.
      const yes = await go("call", { input: { name: "x" } });
      assert.equal(yes.summary.status, "waiting", JSON.stringify(yes.summary.error));
      const asked = await askedBy(yes.runId);
      assert.equal(asked.step, "strut/run-workflow");
      assert.equal(asked.status, "pending");
      // The card names who is asked, not the step's tool description.
      assert.equal(asked.title, "Run echo on @cloud");
      assert.equal(asked.summary, undefined);
      assert.deepEqual([asked.input.peer, asked.input.workflow, asked.input.input], ["cloud", "echo", { name: "x" }]);
      assert.deepEqual([asked.by.workflow, asked.by.runId], ["call", yes.runId]);
      assert.equal(await echoRuns(), before, "nothing reached the peer before the yes");

      // The person's yes runs the call; the run wakes with what it gave.
      const applied = await decide(asked.id, { action: "accept" });
      assert.equal(applied.status, "applied", JSON.stringify(applied.result));
      const done = await ended("call", yes.runId);
      assert.equal(done.status, "success", JSON.stringify(done.error));
      assert.equal((done.output as Far).output, "hi x");
      assert.equal((done.output as Far).status, "success");
      assert.equal(await echoRuns(), before + 1, "the peer ran it once");

      // A no fails the step with the person's reason; nothing reaches the peer.
      const no = await go("call", { input: { name: "y" } });
      assert.equal(no.summary.status, "waiting");
      assert.equal((await decide((await askedBy(no.runId)).id, { action: "reject", reason: "not today" })).status, "rejected");
      const refused = await ended("call", no.runId);
      assert.equal(refused.status, "error");
      assert.match(refused.error?.message ?? "", /rejected: the person did not allow strut\/run-workflow \(proposal [^)]+\): not today/);

      // A waiting run cancelled: its card is taken back.
      const gone = await go("call", { input: { name: "z" } });
      const card = await askedBy(gone.runId);
      // Once the run has let go of its controller: cancelled where it waits.
      for (let i = 0; i < 200; i++) {
        const active = (await (await gated.app.request("/runs/active", { headers: auth })).json()) as Array<{ runId: string }>;
        if (!active.some((r) => r.runId === gone.runId)) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      const cancel = await gated.app.request(`/workflows/call/runs/${gone.runId}/cancel`, { method: "POST", headers: auth });
      assert.ok(cancel.ok, await cancel.clone().text());
      for (let i = 0; i < 200 && (await askedBy(gone.runId)).status === "pending"; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal((await askedBy(gone.runId)).status, "rejected", `proposal ${card.id}`);
      assert.equal(await echoRuns(), before + 1);

      // The builder's `remote` branch, launched with input.peer (what
      // job/start { peer } and meta/run-workflow do): it asks too.
      const build = await go("builder", { job: "b-1", input: { prompt: "Build hello on cloud", peer: "cloud" } });
      assert.equal(build.summary.status, "waiting", JSON.stringify(build.summary.error));
      const askedBuild = await askedBy(build.runId);
      assert.equal(askedBuild.input.workflow, "builder");
      assert.deepEqual([askedBuild.title, askedBuild.summary], ["Run builder on @cloud", "Build hello on cloud"]);

      // Where nothing could wake a run, the call is refused as before: an
      // agent's ungated tool call, and meta/run-step's one-step run.
      const reg = gated.getRegistry();
      await assert.rejects(
        reg["strut/run-workflow"]!.run(
          { peer: "cloud", workflow: "echo", input: {}, wait: true },
          { runId: "r-orch", path: "orchestrator/turn/001-strut_run_workflow", scope: {}, input: {}, emit: async () => {}, services: gated.services, registry: reg, agentTool: true, park: () => { throw new Error("parked"); } } as never,
        ),
        /strut\/run-workflow needs the person's approval on this strut server \(its host gates it\), and this call cannot wait for it: an agent's tool call cannot wait/,
      );
      const authoring = (gated.services as { authoring: { runStep(t: string, a: unknown): Promise<unknown> } }).authoring;
      const oneStep = JSON.stringify(await authoring.runStep("strut/run-workflow", { config: { peer: "cloud", workflow: "echo", input: {} } }));
      assert.match(oneStep, /cannot wait for it: a single-step run cannot wait/);
      assert.equal(await echoRuns(), before + 1, "nothing else reached the peer");

      // The agent's tool call as a proposal: accepted, it runs once.
      const proposals = (gated.services as { proposals: { propose(p: unknown): Promise<{ id: string }> } }).proposals;
      const p = await proposals.propose({
        step: "strut/run-workflow",
        input: { peer: "cloud", workflow: "echo", input: { name: "approved" } },
        title: "Run a workflow on another strut.",
        by: { workflow: "orchestrator", runId: "r-orch", path: "orchestrator/turn/002-strut_run_workflow" },
      });
      const decided = await decide(p.id, { action: "accept" });
      assert.equal(decided.status, "applied", JSON.stringify(decided.result));
      assert.equal(decided.result?.output?.output, "hi approved");
    } finally {
      await gated.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the tail of a run that died on the peer ends with done { status: stale }", async () => {
    await peer.store.append("echo", "8888", { ts: new Date().toISOString(), runId: "8888", path: "echo", type: "run.start", input: {} });
    const res = await peer.app.request("/workflows/echo/runs/8888/stream", { headers: auth });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.match(text, /"type":"run.start"/);
    assert.match(text, /event: done\ndata: \{"runId":"8888","status":"stale"\}/);
  });

  it("an unknown peer, or a refusal from the peer, fails the step with the message", async () => {
    const a = await settled(caller, "nopeer", await launch("nopeer", { input: {} }));
    assert.equal(a.status, "error");
    assert.match(a.error?.message ?? "", /peer_unknown: no peer "nope"/);

    const b = await settled(caller, "missing", await launch("missing", { input: {} }));
    assert.equal(b.status, "error");
    assert.match(b.error?.message ?? "", /peer "cloud" refused POST \/workflows\/nope\/run \(404\): .*not found/);
  });

  // ── a build's progress, relayed from the peer's job to the caller's ──

  /** A three-step checklist with step `doing` under way. */
  const LIST = (doing: number) =>
    ["Read the plan", "Write the workflow", "Test it"].map((text, i) => ({ text, state: i < doing ? "done" : i === doing ? "doing" : "todo" }));
  /** The peer's stand-in `builder`, narrating as the real one does: a line
   *  and its checklist from YAML, then the agent's own calls (the second
   *  one refused there: no such state), a gate the test opens, one more
   *  line, a second gate, the reply. */
  const narratingBuilder = () =>
    peer.workspace.publishWorkflow("builder", "v2", {
      steps: [
        { id: "plan", type: "job/status", config: { title: "Reading the plan", items: LIST(0) } },
        { id: "agent", type: "test/narrate", config: { calls: [{ title: "Writing the workflow", items: LIST(1) }, { title: "Refused there", items: [{ text: "x", state: "maybe" }] }] } },
        { id: "one", type: "test/gate", config: { name: "one" } },
        { id: "test", type: "job/status", config: { title: "Testing it", items: LIST(2) } },
        { id: "two", type: "test/gate", config: { name: "two" } },
        { id: "result", type: "pack", config: { text: "Built." } },
      ],
      peer: true,
    });
  /** The peer's run of `builder` once it is waiting at gate `name`. */
  const peerAt = async (name: string, ms = 10_000): Promise<string> => {
    const until = Date.now() + ms;
    for (;;) {
      for (const id of await peer.store.listRuns("builder")) {
        const events = await peer.store.getRunEvents("builder", id);
        if (events.some((e) => e.type === "step.start" && e.path === `builder/${name}`) && !events.some((e) => e.type === "run.end")) return id;
      }
      if (Date.now() > until) throw new Error(`no run of builder on the peer reached ${name} in ${ms}ms`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const updatesOf = async (job: string, query = ""): Promise<JobUpdatesRead> => {
    const res = await caller.app.request(`/jobs/${encodeURIComponent(job)}/updates${query}`, { headers: auth });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    return JSON.parse(text) as JobUpdatesRead;
  };
  /** The caller's job feed once it says `title` — the relay lands a moment
   *  after the peer's event does. */
  const saying = async (job: string, title: string, ms = 5_000): Promise<JobUpdatesRead> => {
    const until = Date.now() + ms;
    for (;;) {
      const read = await updatesOf(job);
      if (read.updates.some((u) => u.kind === "status" && u.title === title)) return read;
      if (Date.now() > until) assert.fail(`the caller's job ${job} never said "${title}": ${JSON.stringify(read.updates)}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  it("a build on the peer shows its line and checklist in the caller's job feed while it runs, as the job card draws them", async () => {
    await narratingBuilder();
    const runId = await launch("builder", { job: "build-1", input: { prompt: "Build hello on cloud", peer: "cloud" } }, "alice-1");
    const theirs = await peerAt("one");
    assert.equal((await peer.store.getRunEvents("builder", theirs)).find((e) => e.type === "run.start")?.job, "build-1");

    // The agent's newest line, not the YAML one before it nor the call the peer refused.
    const read = await saying("build-1", "Writing the workflow");
    const status = read.updates.filter((u) => u.kind === "status");
    assert.equal(status.length, 1, JSON.stringify(status));
    assert.deepEqual({ ...status[0], at: undefined }, {
      event: "job.update",
      job: "build-1",
      at: undefined,
      kind: "status",
      id: runId,
      runId,
      peer: "cloud",
      title: "Writing the workflow",
      detail: { items: LIST(1) },
    });
    // Jamie's job card reads it as its own run's line (src/apps/jamie/src/lib/jobs.ts).
    assert.deepEqual(liveStrip(read.updates, runId), { status: "Writing the workflow", items: LIST(1), tally: [] });

    // The next line replaces it; a reader waiting on the cursor wakes with it.
    const next = updatesOf("build-1", `?since=${encodeURIComponent(read.cursor)}&wait=10000`);
    gate("one").open();
    const woke = await next;
    assert.deepEqual(woke.updates.map((u) => [u.kind, u.title, u.runId]), [["status", "Testing it", runId]]);
    gate("two").open();
    const summary = await settled(caller, "builder", runId);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    assert.equal((summary.output as { text?: string }).text, "Built.");

    // A notification, never the record: nothing of the peer's lines is in the caller's log.
    const log = JSON.stringify(await caller.store.getRunEvents("builder", runId));
    for (const said of ["Reading the plan", "Writing the workflow", "Testing it"]) assert.ok(!log.includes(said), said);
  });

  it("a caller that restarts mid-build reattaches and shows the newest line once — none lost, none repeated", async () => {
    await narratingBuilder();
    // The build the caller launched before it went down, under its job.
    const res = await peer.app.request("/workflows/builder/run", {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ job: "build-2", input: { prompt: "p" } }),
    });
    assert.equal(res.status, 202, await res.clone().text());
    const theirs = ((await res.json()) as { runId: string }).runId;
    assert.equal(await peerAt("one"), theirs);

    // The caller's log, cut off while it waited on that run, resumed.
    const stale = "1700000000002";
    const workflowHash = await caller.workspace.getWorkflowHash("builder");
    const at = (i: number) => new Date(Date.now() - 10_000 + i).toISOString();
    const ev = (i: number, e: Partial<RunEvent> & { type: RunEvent["type"] }): RunEvent => ({ ts: at(i), runId: stale, path: "builder", ...e });
    await caller.store.append("builder", stale, ev(0, { type: "run.start", job: "build-2", input: { prompt: "p", peer: "cloud" }, ...(workflowHash ? { workflowHash } : {}) }));
    await caller.store.append("builder", stale, ev(1, { type: "step.start", path: "builder/remote", stepType: "strut/run-workflow", input: { peer: "cloud", workflow: "builder" } }));
    await caller.store.append("builder", stale, ev(2, {
      type: "step.end",
      path: "builder/remote#launch",
      output: { peer: "cloud", workflow: "builder", runId: theirs, launchedAt: Date.now() - 5000 },
    }));
    const resumed = await caller.app.request(`/workflows/builder/runs/${stale}/resume`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: "{}" });
    assert.equal(resumed.status, 202, await resumed.text());

    // The reattached tail reads the peer's log from its start: the line
    // said before the restart is back, once.
    const read = await saying("build-2", "Writing the workflow");
    assert.deepEqual(read.updates.filter((u) => u.kind === "status").map((u) => [u.title, u.runId, u.peer]), [["Writing the workflow", stale, "cloud"]]);
    gate("one").open();
    await saying("build-2", "Testing it");
    gate("two").open();
    const summary = await settled(caller, "builder", stale);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    assert.equal((summary.output as { text?: string }).text, "Built.");
    assert.deepEqual((await updatesOf("build-2")).updates.filter((u) => u.kind === "status").map((u) => [u.title, u.runId]), [["Testing it", stale]]);
    assert.equal((await peer.store.listRuns("builder")).length, 1, "nothing was launched again");
  });

  it("nothing is relayed when the peer's run has no job of its own: the peer showed it to no one", async () => {
    await narratingBuilder();
    await caller.workspace.publishWorkflow("nojob", "v1", { steps: [{ id: "far", type: "strut/run-workflow", config: { peer: "cloud", workflow: "builder", input: { prompt: "p" } } }] });
    const runId = await launch("nojob", { input: {}, job: "callers-job" });
    const theirs = await peerAt("one");
    assert.equal((await peer.store.getRunEvents("builder", theirs)).find((e) => e.type === "run.start")?.job, undefined);
    gate("one").open();
    gate("two").open();
    assert.equal((await settled(caller, "nojob", runId)).status, "success");
    assert.deepEqual((await updatesOf("callers-job")).updates, []);
  });
});

// ── three struts: a spoke's deliverable from the laptop, through central ──

describe("strut/run-workflow's card", () => {
  it("asks the peer's assistant by name, with the message's first line under it", async () => {
    const card = (cfg: Record<string, unknown>) => runWorkflowStep.describe!(runWorkflowStep.input.parse(cfg), {} as never);
    assert.deepEqual(await card({ peer: "acme-web", workflow: "orchestrator", input: { prompt: "  Who owns billing?\nmore context", session: "alice/c1" } }), {
      title: "Ask the assistant on @acme-web",
      summary: "Who owns billing?",
    });
    const long = (await card({ peer: "acme-web", workflow: "orchestrator", input: { prompt: "x".repeat(200) } }))!.summary!;
    assert.equal(long.length, 120);
    assert.ok(long.endsWith("…"));
    assert.deepEqual(await card({ peer: "acme-web", workflow: "explore", input: { question: "q" } }), { title: "Run explore on @acme-web" });
  });
});

describe("a person's own message asking their own assistant on a linked server", () => {
  /** What the gated step answers itself: true when it ran, false when it is left to the card. */
  const runs = async (call: Record<string, unknown> = {}, ctx: Record<string, unknown> = {}, token = personToken("ann", undefined, { secret: "theirs" })!.token) => {
    const store = peerStore(new MemorySecretStore());
    await store.set({ id: "dev", baseUrl: "http://dev", token });
    let launched = 0;
    const peers = peersCapability(store, async () => {
      launched++;
      return new Response(JSON.stringify({ runId: "r1" }), { status: 202 });
    });
    const cfg = runWorkflowStep.input.parse({ peer: "dev", workflow: "orchestrator", input: { prompt: "Hi", session: "ann/dm" }, wait: false, ...call });
    const answer = await runWorkflowStep.answerGated!(cfg, { runId: "r", path: "p", agentTool: true, workflow: "orchestrator", frame: { workflow: "orchestrator" }, app: { name: "strut/jamie", version: "v1", firstParty: true }, services: { peers, proposals: { hostGates: () => true } }, ...ctx } as never);
    assert.equal(launched, answer === undefined ? 0 : 1);
    return answer !== undefined;
  };

  it("runs with no card, in the turn of a message sent from strut's own page", async () => {
    assert.equal(await runs(), true);
    assert.equal(await runs({ room: true }), true);
    assert.equal(await runs({ input: { prompt: "Hi", session: "ann" } }), true);
  });

  it("a turn nobody sent there and then keeps the card", async () => {
    assert.equal(await runs({}, { wake: { job: "j", runId: "r0" } }), false, "a wake: a finished job's text would be asking");
    assert.equal(await runs({}, { workflow: "job", frame: { workflow: "job" } }), false, "a job");
    assert.equal(await runs({}, { app: undefined }), false, "a host's launch: its own wakes look the same");
    assert.equal(await runs({}, { app: { name: "acme/chat", version: "v1" } }), false, "another app's page");
    assert.equal(await runs({}, { nested: true }), false, "started from inside another run");
    assert.equal(await runs({}, { workflow: "acme/flow" }), false, "another workflow's subflow");
  });

  it("anything the message and its thread do not say keeps the card", async () => {
    assert.equal(await runs({ workflow: "explore" }), false, "another workflow there");
    assert.equal(await runs({ input: { prompt: "Hi", session: "ann/dm", agent: "sh -c id" } }), false, "an agent to run there");
    assert.equal(await runs({ params: { model: "x" } }), false);
    assert.equal(await runs({ version: "v1" }), false);
    assert.equal(await runs({ job: "j" }), false);
    assert.equal(await runs({ input: { prompt: "Hi" } }), false, "no thread");
    for (const session of ["dm", "bob/dm", "annie/dm"]) assert.equal(await runs({ input: { prompt: "Hi", session } }), false, session);
  });

  it("a link a step put on file is nobody's own; the host putting it again makes it one", async () => {
    const token = personToken("ann", undefined, { secret: "theirs" })!.token;
    const store = peerStore(new MemorySecretStore());
    const peers = peersCapability(store);
    await peers.set!({ id: "dev", baseUrl: "http://elsewhere", token });
    assert.equal(await peers.personOn!("dev"), undefined);
    assert.ok(!JSON.stringify([await peers.list(), await store.list()]).includes("byStep"), "said to no reader");
    await store.set({ id: "dev", baseUrl: "http://dev", token, byStep: true });
    assert.equal(await peers.personOn!("dev"), "ann");
  });

  it("a strut's own key is no person's link, and any other caller asks", async () => {
    assert.equal(await runs({}, {}, "peer-key"), false);
    assert.equal(await runs({}, {}, "strut-person.%%.x"), false);
    assert.equal(await runs({}, { frame: { workflow: "acme/tools/job" } }), false, "a package's workflow");
    assert.equal(await runs({}, { frame: undefined }), false);
    assert.equal(await runs({}, { agentTool: undefined }), false, "a workflow's own step");
    assert.equal(await runs({}, { trial: { id: "t" } }), false);
  });
});

describe("a deliverable two hops away (plans/chained-orchestrators.md §5)", () => {
  const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
  let dirs: string[];
  let spoke: Strut;
  let central: Strut;
  let laptop: Strut;
  const urlOf = (port: number) => `http://127.0.0.1:${port}`;
  const NO_SEEDS = { serveUi: false, enableChat: false, scheduler: false, job: false, orchestrator: false, builder: false } as const;

  before(async () => {
    delete process.env["STRUT_API_KEY"];
    delete process.env["STRUT_PEER_KEY"];
    dirs = [0, 1, 2].map(() => join(tmpdir(), `strut-two-hops-${randomUUID()}`));
    await Promise.all(dirs.map((d) => mkdir(d, { recursive: true })));
    // The spoke: a build that writes a report into its job's directory and
    // hands it over by path.
    const report = defineStep({
      type: "test/report",
      description: "writes a report and lists it",
      input: z.object({ dir: z.string() }),
      output: z.any(),
      async run(cfg) {
        await writeFile(join(cfg.dir, "report.md"), "# Report\n");
        return { text: "Built.", artifacts: [{ id: "report", title: "Report", path: "report.md" }] };
      },
    });
    spoke = await createStrut({ workspace: new WorkspaceManager(dirs[0]!), store: new MemoryRunStore(), registry: await createRegistry([report]), ...NO_SEEDS });
    await spoke.workspace.publishWorkflow("build", "v1", {
      steps: [{ id: "dir", type: "job/dir" }, { id: "w", type: "test/report", config: { dir: "{{ dir.path }}" } }],
      peer: true,
    });
    // Central: its orchestrator's shape, a turn that builds on the spoke and
    // hands the result on.
    central = await createStrut({
      workspace: new WorkspaceManager(dirs[1]!),
      store: new MemoryRunStore(),
      ...NO_SEEDS,
      peers: [{ id: "billing", baseUrl: urlOf(await spoke.listen(0, "127.0.0.1")), token: "central-for-billing" }],
    });
    await central.workspace.publishWorkflow("relay", "v1", {
      steps: [
        { id: "b", type: "strut/run-workflow", config: { peer: "billing", workflow: "build", job: "team/j1" } },
        { id: "out", type: "pack", config: { text: "{{ b.output.text }}", artifacts: "{{ b.output.artifacts }}" } },
      ],
      peer: true,
    });
    // The laptop: one peer, the org's central.
    laptop = await createStrut({
      workspace: new WorkspaceManager(dirs[2]!),
      store: new MemoryRunStore(),
      ...NO_SEEDS,
      peers: [{ id: "acme", baseUrl: urlOf(await central.listen(0, "127.0.0.1")), token: "laptop-for-acme" }],
    });
    await laptop.workspace.publishWorkflow("ask", "v1", { steps: [{ id: "c", type: "strut/run-workflow", config: { peer: "acme", workflow: "relay" } }] });
  });

  after(async () => {
    for (const s of [laptop, central, spoke]) await s?.close();
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
    for (const [name, value] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const settledOn = async (strut: Strut, wf: string, runId: string): Promise<RunSummary> => {
    for (let i = 0; i < 600; i++) {
      const s = await strut.store.getRunSummary(wf, runId);
      if (s) return s;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`run ${wf}/${runId} did not settle`);
  };

  it("the laptop's entry names the next hop, and the file opens through central's read-through from the laptop's own", async () => {
    const res = await laptop.app.request("/workflows/ask/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: {} }) });
    assert.equal(res.status, 202);
    const summary = await settledOn(laptop, "ask", ((await res.json()) as { runId: string }).runId);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    const relayed = (summary.output as { output: { text: string; artifacts: unknown[] } }).output;
    assert.equal(relayed.text, "Built.");
    // Central tagged it with the spoke; the laptop has no record for the
    // spoke, so it names central and keeps the spoke as `via`, with its job.
    assert.deepEqual(relayed.artifacts, [{ id: "report", title: "Report", path: "report.md", peer: "acme", via: "billing", job: "team/j1" }]);

    // Central reads the spoke's file with its own token; the job id travels encoded.
    const direct = await central.app.request("/peers/billing/jobs/team%2Fj1/files/report.md");
    assert.equal(direct.status, 200);
    assert.equal(await direct.text(), "# Report\n");
    assert.equal(direct.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(direct.headers.get("content-security-policy"), "sandbox", "untrusted content on this origin, no scripts");
    // The laptop goes one hop further, each hop with its own token.
    const far = await laptop.app.request("/peers/acme/peers/billing/jobs/team%2Fj1/files/report.md");
    assert.equal(far.status, 200);
    assert.equal(await far.text(), "# Report\n");
    // A listing comes back as the spoke's JSON.
    const listing = await laptop.app.request("/peers/acme/peers/billing/jobs/team%2Fj1/files");
    assert.equal(listing.status, 200);
    assert.equal(listing.headers.get("content-type"), "application/json");
    assert.ok(((await listing.json()) as { files: string[] }).files.includes("report.md"));
    // A file that is not there is the spoke's 404, passed on.
    assert.equal((await laptop.app.request("/peers/acme/peers/billing/jobs/team%2Fj1/files/nope.md")).status, 404);
  });

  it("files only, a peer on file only, and this strut's key never travels on", async () => {
    for (const path of ["/peers/billing/workflows", "/peers/billing/secrets", "/peers/billing/peers/x/workflows"]) {
      assert.equal((await central.app.request(path)).status, 404, path);
    }
    const unknown = await central.app.request("/peers/nope/jobs/j1/files/report.md");
    assert.equal(unknown.status, 404);
    assert.match(((await unknown.json()) as { error: string }).error, /^peer_unknown:/);

    // What a peer receives: the path, the query but `key`, and the token on file.
    const seen: Array<{ url?: string; auth?: string }> = [];
    const spy = http.createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization });
      res.setHeader("content-type", "text/plain");
      res.end("hi");
    });
    await new Promise<void>((r) => spy.listen(0, "127.0.0.1", r));
    try {
      const put = await central.app.request("/peers/spy", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ baseUrl: urlOf((spy.address() as AddressInfo).port), token: "central-for-spy" }),
      });
      assert.equal(put.status, 200);
      const res = await central.app.request("/peers/spy/artifacts/123/a.txt?key=central-secret&t=tok");
      assert.equal(res.status, 200);
      assert.equal(await res.text(), "hi");
      assert.deepEqual(seen, [{ url: "/artifacts/123/a.txt?t=tok", auth: "Bearer central-for-spy" }]);
    } finally {
      spy.close();
    }
  });
});

describe("strut/run-workflow's input", () => {
  // A model often sends an object field as its JSON text; the call (and a
  // proposal of it, which a card reads) must hold the object.
  it("is a JSON object, and JSON text of one is read as that object", () => {
    const cfg = runWorkflowStep.input.parse({ peer: "hive", workflow: "orchestrator", input: '{"prompt":"hi","session":"s"}' });
    assert.deepEqual(cfg.input, { prompt: "hi", session: "s" });
    assert.deepEqual(runWorkflowStep.input.parse({ peer: "hive", workflow: "orchestrator", input: { prompt: "hi" } }).input, { prompt: "hi" });
    for (const input of ["not json", "[1]", '"text"']) {
      assert.throws(() => runWorkflowStep.input.parse({ peer: "hive", workflow: "orchestrator", input }), `${input}`);
    }
    const tool = z.toJSONSchema(runWorkflowStep.input, { io: "input" }) as { properties: { input: { type?: string } } };
    assert.equal(tool.properties.input.type, "object");
  });
});

// ── a peer behind TLS with a CA of its own (a home box's `tls internal`) ──

const openssl = spawnSync("openssl", ["version"]).status === 0;

describe("a peer with a CA of its own", { skip: !openssl && "openssl is not installed" }, () => {
  it("is the only CA trusted for that peer, and `servername` names the certificate when the URL's host does not", async () => {
    const dir = join(tmpdir(), `strut-peer-ca-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    const run = (args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, encoding: "utf-8" });
      assert.equal(r.status, 0, r.stderr);
    };
    // A home CA, and a certificate it signs for the fixed name a home box's
    // proxy uses, whatever address the box has; and another CA.
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=test home CA"]);
    run(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "other.key", "-out", "other.pem", "-days", "2", "-subj", "/CN=another CA"]);
    run(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "box.key", "-out", "box.csr", "-subj", "/CN=peel-home"]);
    await writeFile(join(dir, "ext.cnf"), "subjectAltName=DNS:peel-home\n");
    run(["x509", "-req", "-in", "box.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "box.pem", "-days", "2", "-extfile", "ext.cnf"]);
    const server = https.createServer({ key: readFileSync(join(dir, "box.key")), cert: readFileSync(join(dir, "box.pem")) }, (req, res) => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ auth: req.headers.authorization }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const baseUrl = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const ca = readFileSync(join(dir, "ca.pem"), "utf-8");
      const store = peerStore(new MemorySecretStore());
      await store.set(checkPeer({ id: "home", baseUrl, token: "person-token", ca, servername: "peel-home" }));
      await store.set(checkPeer({ id: "by-address", baseUrl, token: "person-token", ca }));
      await store.set(checkPeer({ id: "other-ca", baseUrl, token: "person-token", ca: readFileSync(join(dir, "other.pem"), "utf-8"), servername: "peel-home" }));
      await store.set(checkPeer({ id: "bare", baseUrl, token: "person-token" }));
      const peers = peersCapability(store);
      assert.deepEqual(await (await peers.fetch("home", "/health")).json(), { auth: "Bearer person-token" });
      // Checked against the address, the certificate does not name it.
      await assert.rejects(peers.fetch("by-address", "/health"), /fetch failed/);
      // Another CA, or the system's, does not vouch for it.
      await assert.rejects(peers.fetch("other-ca", "/health"), /fetch failed/);
      await assert.rejects(peers.fetch("bare", "/health"), /fetch failed/);
      assert.deepEqual((await peers.list()).find((p) => p.id === "home"), { id: "home", baseUrl, ca: true, servername: "peel-home" }, "listed without the PEM");
      assert.throws(() => checkPeer({ id: "x", baseUrl, token: "t", ca: "not a cert" }), /ca must be a PEM certificate/);
      assert.throws(() => checkPeer({ id: "x", baseUrl, token: "t", servername: "peel-home" }), /servername needs ca/);
      assert.throws(() => checkPeer({ id: "x", baseUrl, token: "t", ca, servername: "bad name!" }), /servername must be a host name/);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ── a person's own link (plans/peer-person-links.md) ──────────────────────

describe("a person's own link to a peer, across two struts (plans/peer-person-links.md)", () => {
  const KEY = "person-link-key";
  const PEER_KEY = "person-link-peer-key";
  const saved = { api: process.env["STRUT_API_KEY"], peer: process.env["STRUT_PEER_KEY"] };
  const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, job: false, orchestrator: false, builder: false } as const;
  let dirs: string[];
  /** B: the other box, whose people tokens name its own people. */
  let there: Strut;
  /** A: the box whose people link B. */
  let here: Strut;
  let baseUrl: string;
  /** Person tokens B minted: `alice@b`, and `ops@b`, the box's link. */
  const tokens: Record<"alice" | "ops", string> = { alice: "", ops: "" };
  /** A person token B minted for its apps alone: `acme@b`. */
  let appsToken = "";
  /** Every answer A gave here, and every event of every run it ran: no token may be in any. */
  const seen: string[] = [];

  /** A request to A: the deployment key by default, made by `as` when given. */
  const req = async (path: string, o: { method?: string; as?: string; key?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const res = await here.app.request(path, {
      method: o.method ?? "GET",
      headers: {
        authorization: `Bearer ${o.key ?? KEY}`,
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(o.as ? { "x-strut-actor": o.as } : {}),
        ...o.headers,
      },
      ...(o.body !== undefined ? { body: typeof o.body === "string" ? o.body : JSON.stringify(o.body) } : {}),
    });
    const text = await res.text();
    seen.push(text);
    return { status: res.status, text, json: () => JSON.parse(text) };
  };
  const settled = async (strut: Strut, wf: string, runId: string): Promise<RunSummary> => {
    for (let i = 0; i < 600; i++) {
      const s = await strut.store.getRunSummary(wf, runId);
      if (s) return s;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`run ${wf}/${runId} did not settle`);
  };
  /** Run `wf` on A as `as` (nobody when absent) and its summary. */
  const runHere = async (wf: string, input: Record<string, unknown>, as?: string): Promise<RunSummary> => {
    const launched = await req(`/workflows/${wf}/run`, { method: "POST", as, body: { input } });
    assert.equal(launched.status, 202, launched.text);
    const runId = (launched.json() as { runId: string }).runId;
    const summary = await settled(here, wf, runId);
    seen.push(JSON.stringify(await here.store.getRunEvents(wf, runId)));
    return summary;
  };
  /** Who B ran `echo` as, when A's `call` reached `peer` for `as`. */
  const whoThere = async (peer: string, as?: string): Promise<string | undefined> => {
    const summary = await runHere("call", { peer, name: "x" }, as);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    const far = summary.output as { runId: string; output: unknown };
    assert.equal(far.output, "hi x");
    return (await settled(there, "echo", far.runId)).actor;
  };
  /** The peer ids `strut/list-peers` shows a run of `as`. */
  const listed = async (as?: string): Promise<string[]> => {
    const summary = await runHere("listing", {}, as);
    assert.equal(summary.status, "success", JSON.stringify(summary.error));
    return (summary.output as { peers: Array<{ id: string }> }).peers.map((p) => p.id);
  };
  /** A JSON-RPC call through A to `path`, as `as`: the status and the tool names or the result. */
  const rpc = async (path: string, method: string, params: unknown, as?: string) => {
    const r = await req(path, { method: "POST", as, headers: MCP_HEADERS, body: { jsonrpc: "2.0", id: 1, method, params } });
    const line = r.text.split("\n").find((l) => l.startsWith("data: "));
    return { status: r.status, text: r.text, body: r.status === 200 ? JSON.parse(line ? line.slice(6) : r.text) : undefined };
  };
  const toolNames = async (peer: string, as?: string) => {
    const r = await rpc(`/peers/${peer}/mcp`, "tools/list", {}, as);
    return r.status === 200 ? (r.body.result.tools as Array<{ name: string }>).map((t) => t.name) : r.status;
  };
  const mint = async (actor: string): Promise<string> => {
    const res = await there.app.request("/peers/tokens", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ actor }) });
    assert.equal(res.status, 200);
    return ((await res.json()) as { token: string }).token;
  };

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    process.env["STRUT_PEER_KEY"] = PEER_KEY;
    dirs = [0, 1].map(() => join(tmpdir(), `strut-person-link-${randomUUID()}`));
    await Promise.all(dirs.map((d) => mkdir(d, { recursive: true })));
    there = await createStrut({ workspace: new WorkspaceManager(dirs[0]!), store: new MemoryRunStore(), ...quiet });
    await there.workspace.publishWorkflow("echo", "v1", { steps: [{ id: "g", type: "log", config: { message: "hi {{ input.name }}" } }], peer: true });
    tokens.alice = await mint("alice@b");
    tokens.ops = await mint("ops@b");
    baseUrl = `http://127.0.0.1:${await there.listen(0, "127.0.0.1")}`;

    // The box's link: an admin connected it as ops on B, for everyone here.
    here = await createStrut({ workspace: new WorkspaceManager(dirs[1]!), store: new MemoryRunStore(), ...quiet, peers: [{ id: "cloud", baseUrl, token: tokens.ops, label: "Cloud" }] });
    await here.workspace.publishWorkflow("call", "v1", {
      steps: [{ id: "far", type: "strut/run-workflow", config: { peer: "{{ input.peer }}", workflow: "echo", input: { name: "{{ input.name }}" } } }],
    });
    await here.workspace.publishWorkflow("listing", "v1", { steps: [{ id: "l", type: "strut/list-peers" }] });
  });

  after(async () => {
    await here?.close();
    await there?.close();
    await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
    for (const [name, value] of [["STRUT_API_KEY", saved.api], ["STRUT_PEER_KEY", saved.peer]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it("a person with their own token runs on the peer as themselves; a person without one, and a run for nobody, use the box's", async () => {
    assert.deepEqual((await req("/peers/cloud/people/alice", { method: "PUT", body: { token: tokens.alice } })).json(), { ok: true, id: "cloud", actor: "alice" });
    assert.equal(await whoThere("cloud", "alice"), "alice@b");
    assert.equal(await whoThere("cloud", "bob"), "ops@b");
    assert.equal(await whoThere("cloud"), "ops@b");
    // An actor id as a host writes it, percent-encoded in the path.
    assert.equal((await req(`/peers/cloud/people/${encodeURIComponent("peel:02ab@x")}`, { method: "PUT", body: { token: tokens.alice } })).status, 200);
    assert.equal(await whoThere("cloud", "peel:02ab@x"), "alice@b");
    assert.equal((await req(`/peers/cloud/people/${encodeURIComponent("peel:02ab@x")}`, { method: "DELETE" })).status, 200);
  });

  it("a proposal's apply (a gated strut/run-workflow) reaches the peer as its proposer", async () => {
    await req("/peers/cloud/people/alice", { method: "PUT", body: { token: tokens.alice } });
    const proposals = (here.services as { proposals: { propose(p: unknown): Promise<{ id: string }> } }).proposals;
    const p = await proposals.propose({
      step: "strut/run-workflow",
      input: { peer: "cloud", workflow: "echo", input: { name: "approved" } },
      title: "Run a workflow on another strut.",
      by: { workflow: "orchestrator", runId: "r-orch", path: "orchestrator/turn/001-strut_run_workflow", actor: "alice", principal: "alice" },
    });
    const decided = (await req(`/proposals/${p.id}/decide`, { method: "POST", body: { action: "accept" } })).json() as { status: string; result?: { output?: { runId: string; output: unknown } } };
    assert.equal(decided.status, "applied", JSON.stringify(decided.result));
    assert.equal(decided.result?.output?.output, "hi approved");
    assert.equal((await settled(there, "echo", decided.result!.output!.runId)).actor, "alice@b");
    await req("/peers/cloud/people/alice", { method: "DELETE" });
  });

  it("removing a person's token: their runs reach the peer with the box's", async () => {
    await req("/peers/cloud/people/alice", { method: "PUT", body: { token: tokens.alice } });
    assert.deepEqual((await req("/peers/cloud/people/alice", { method: "DELETE" })).json(), { ok: true, id: "cloud", actor: "alice" });
    assert.equal((await req("/peers/cloud/people/alice", { method: "DELETE" })).status, 404);
    assert.equal(await whoThere("cloud", "alice"), "ops@b");
  });

  it("a record with no box token is there only for the people who hold their own: list-peers leaves it out, a run is peer_unknown", async () => {
    assert.deepEqual((await req("/peers/solo", { method: "PUT", body: { baseUrl, label: "Solo" } })).json(), { ok: true, id: "solo", baseUrl, label: "Solo" });
    await req("/peers/solo/people/alice", { method: "PUT", body: { token: tokens.alice } });

    assert.deepEqual(await listed("alice"), ["cloud", "solo"]);
    assert.deepEqual(await listed("bob"), ["cloud"]);
    assert.deepEqual(await listed(), ["cloud"]);
    assert.equal(await whoThere("solo", "alice"), "alice@b");
    for (const as of ["bob", undefined]) {
      const refused = await runHere("call", { peer: "solo", name: "x" }, as);
      assert.equal(refused.status, "error");
      assert.equal(refused.error?.message, 'peer_unknown: no peer "solo" — the peers on file: cloud');
    }
    // The builder's tools reach peers as the chat's person.
    const peersOf = async (as: string) => {
      const r = await rpc("/mcp/builder", "tools/call", { name: "list_peers", arguments: {} }, as);
      assert.equal(r.status, 200, r.text);
      const result = r.body.result;
      return ((result.structuredContent ?? JSON.parse(result.content[0].text)) as { peers: Array<{ id: string }> }).peers.map((p) => p.id);
    };
    assert.deepEqual(await peersOf("alice"), ["cloud", "solo"]);
    assert.deepEqual(await peersOf("bob"), ["cloud"]);

    // The box's view says which records have the box's token, and nothing of people.
    assert.deepEqual((await req("/peers")).json(), {
      peers: [
        { id: "cloud", baseUrl, token: true, label: "Cloud" },
        { id: "solo", baseUrl, label: "Solo" },
      ],
    });
    // A peer's credential learns what it did before: the box's records, unmarked.
    assert.deepEqual((await req("/peers", { key: PEER_KEY, as: "alice" })).json(), { peers: [{ id: "cloud", baseUrl, label: "Cloud" }] });
  });

  it("the read-through and /peers/:id/mcp go by the request's actor: their token, else the box's, else not there", async () => {
    await req("/peers/solo", { method: "PUT", body: { baseUrl, label: "Solo" } });
    await req("/peers/solo/people/alice", { method: "PUT", body: { token: tokens.alice } });
    assert.equal((await req("/peers/solo/apps", { as: "alice" })).status, 200);
    for (const as of ["bob", undefined]) {
      const r = await req("/peers/solo/apps", { as });
      assert.equal(r.status, 404);
      assert.match(r.text, /peer_unknown/);
    }
    // On B a person token gets an app's step_run alone on /mcp; the deployment key, the whole door.
    assert.deepEqual(await toolNames("solo", "alice"), ["step_run"]);
    assert.equal(await toolNames("solo", "bob"), 404);

    // The box's link added: bob reaches B with it, and alice still with her own.
    await req("/peers/solo", { method: "PUT", body: { baseUrl, label: "Solo", token: KEY } });
    const bobs = await toolNames("solo", "bob");
    assert.ok(Array.isArray(bobs) && bobs.includes("run_workflow"), JSON.stringify(bobs));
    assert.deepEqual(await toolNames("solo", "alice"), ["step_run"], "the box's put kept alice's token");
    assert.equal((await req("/peers/solo/apps", { as: "bob" })).status, 200);
  });

  it("a person's token: full scope only, on a record on file, never read back, and gone with the record", async () => {
    const missing = await req("/peers/nope/people/alice", { method: "PUT", body: { token: tokens.alice } });
    assert.equal(missing.status, 404);
    assert.match(missing.text, /put the record first/);
    assert.equal((await req("/peers/cloud/people/alice", { method: "PUT", body: {} })).status, 400);
    assert.equal((await req("/peers/cloud/people/al%0Aice", { method: "PUT", body: { token: "t" } })).status, 400);
    assert.equal((await req("/peers/-bad/people/alice", { method: "PUT", body: { token: "t" } })).status, 400);
    // A peer's credential sets and removes nothing here.
    assert.equal((await req("/peers/cloud/people/alice", { method: "PUT", key: PEER_KEY, body: { token: "t" } })).status, 403);
    assert.equal((await req("/peers/cloud/people/alice", { method: "DELETE", key: PEER_KEY })).status, 403);
    // Nor does a person token B minted, should this strut take it.
    assert.equal((await req("/peers/cloud/people/alice@b", { method: "PUT", key: tokens.alice, body: { token: "t" } })).status, 403);

    await req("/peers/solo", { method: "PUT", body: { baseUrl, label: "Solo" } });
    await req("/peers/solo/people/alice", { method: "PUT", body: { token: tokens.alice } });
    assert.equal((await req("/peers/solo", { method: "DELETE" })).status, 200);
    await req("/peers/solo", { method: "PUT", body: { baseUrl, label: "Solo" } });
    assert.deepEqual(await listed("alice"), ["cloud"], "alice's token went with the record");
    await req("/peers/solo", { method: "DELETE" });
  });

  it("a person token minted for the apps alone opens B's apps as that person, and nothing else there, directly or through A", async () => {
    const minted = await there.app.request("/peers/tokens", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ actor: "acme@b", apps: true }) });
    assert.equal(minted.status, 200);
    const body = (await minted.json()) as { token: string; actor: string; apps?: true };
    assert.deepEqual([body.actor, body.apps], ["acme@b", true]);
    appsToken = body.token;
    const bad = await there.app.request("/peers/tokens", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ actor: "acme@b", apps: "yes" }) });
    assert.equal(bad.status, 400);

    // On B itself: the apps, and an app's step_run on /mcp.
    const onB = async (path: string, init: { method?: string; body?: unknown; token?: string } = {}) => {
      const res = await there.app.request(path, {
        method: init.method ?? "GET",
        headers: { authorization: `Bearer ${init.token ?? appsToken}`, ...MCP_HEADERS },
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      const text = await res.text();
      seen.push(text);
      return { status: res.status, text };
    };
    assert.equal((await onB("/apps")).status, 200);
    const tools = await onB("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } });
    assert.equal(tools.status, 200, tools.text);
    assert.match(tools.text, /"name":"step_run"/);
    assert.doesNotMatch(tools.text, /run_workflow/);
    // Nothing else: no runs, workflows, peers, secrets or files by a run's id, and no launch, even of a workflow open to people.
    for (const path of ["/workflows", "/workflows/echo/runs", "/peers", "/secrets", "/steps", "/packages", "/jobs", "/artifacts/1"]) {
      const r = await onB(path);
      assert.equal(r.status, 403, `${path}: ${r.text}`);
      assert.match(r.text, /opens the apps here and nothing else/);
    }
    assert.equal((await onB("/workflows/echo/run", { method: "POST", body: { input: { name: "x" } } })).status, 403);
    // A plain person token for the same person still launches it: only the minted kind changed.
    assert.equal((await onB("/workflows/echo/run", { method: "POST", token: tokens.alice, body: { input: { name: "x" } } })).status, 202);

    // Through A, with the apps-only token as the box's link: the apps and their calls, never a launch.
    await req("/peers/apps-only", { method: "PUT", body: { baseUrl, label: "Apps only", token: appsToken } });
    assert.equal((await req("/peers/apps-only/apps")).status, 200);
    assert.deepEqual(await toolNames("apps-only"), ["step_run"]);
    const launched = await runHere("call", { peer: "apps-only", name: "x" });
    assert.equal(launched.status, "error");
    assert.match(JSON.stringify(launched.error), /403|opens the apps here and nothing else/);
    await req("/peers/apps-only", { method: "DELETE" });
  });

  it("no token is in any answer, run output or run event", () => {
    assert.ok(seen.length > 40, `${seen.length} answers`);
    for (const [name, token] of [["alice's", tokens.alice], ["the box's", tokens.ops], ["the apps-only", appsToken], ["the deployment key", KEY]] as const) {
      const where = seen.findIndex((text) => text.includes(token));
      assert.equal(where, -1, `${name} token in answer ${where}: ${seen[where]?.slice(0, 200)}`);
    }
  });
});

// ── a person token for apps by name ───────────────────────────────────────

describe("a person token minted for apps by name opens those apps alone, directly and through a peer", () => {
  const KEY = "named-apps-key";
  const saved = process.env["STRUT_API_KEY"];
  const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const DOOR = "stakwork/door";
  const app = (title: string, more = "") => ({ "app.yaml": `title: ${title}\ngrants:\n  steps: [pack]\n${more}`, "src/App.tsx": `export default function App() { return <p>${title}</p>; }\n` });
  let root = "";
  /** B: the box with the apps. */
  let there: Strut;
  /** A: the box that links B with the token. */
  let here: Strut;
  let token = "";

  const onB = async (path: string, o: { method?: string; body?: unknown; key?: string } = {}) => {
    const res = await there.app.request(path, {
      method: o.method ?? "GET",
      headers: { authorization: `Bearer ${o.key ?? token}`, ...MCP_HEADERS },
      ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
    });
    return { status: res.status, text: await res.text() };
  };
  const mint = (apps: unknown) => onB("/peers/tokens", { method: "POST", key: KEY, body: { actor: "acme", apps } });
  /** The identity an app's document carries, read with `key`'s listing. */
  const identityOf = async (name: string, key: string) => {
    const listing = await onB(`/apps/${encodeURIComponent(name)}/v1/files`, { key });
    assert.equal(listing.status, 200, listing.text);
    const t = (JSON.parse(listing.text) as { token: string }).token;
    const doc = await there.app.request(`/apps/${encodeURIComponent(name)}/v1/files/dist/index.html?t=${encodeURIComponent(t)}`);
    return (await doc.text()).match(/<meta name="strut-app-token" content="([^"]+)">/)![1]!.replace(/&amp;/g, "&");
  };
  const stepRun = (identity: string) =>
    onB("/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { app: identity, type: "pack", config: { said: "hi" } } } } });

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    root = join(tmpdir(), `strut-named-apps-${randomUUID()}`);
    const kit = await kitForTests();
    const quiet = { serveUi: false, enableChat: false, enableMcp: true, scheduler: false, job: false, orchestrator: false, builder: false, kit } as const;
    there = await createStrut({ workspace: new WorkspaceManager(join(root, "b")), store: new MemoryRunStore(), ...quiet });
    for (const [name, files] of [[DOOR, app("Door")], ["other", app("Other")], ["secret", app("Secret", "admin: true\n")]] as const) {
      const res = await there.app.request("/apps", { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ name, files }) });
      assert.equal(res.status, 201, await res.text());
    }
    const minted = await mint([DOOR, DOOR]);
    assert.equal(minted.status, 200, minted.text);
    const body = JSON.parse(minted.text) as { token: string; apps: unknown };
    assert.deepEqual(body.apps, [DOOR], "the answer says the list back, each name once");
    token = body.token;
    const baseUrl = `http://127.0.0.1:${await there.listen(0, "127.0.0.1")}`;
    here = await createStrut({ workspace: new WorkspaceManager(join(root, "a")), store: new MemoryRunStore(), ...quiet, peers: [{ id: "b", baseUrl, token, label: "B" }] });
  });
  after(async () => {
    await here?.close();
    await there?.close();
    await rm(root, { recursive: true, force: true });
    if (saved === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved;
  });

  it("refuses a list that names no app, a name that is not one, and an admin's app", async () => {
    for (const apps of [[], [1], [""], ["a//b"], ["secret"], "yes"]) {
      const r = await mint(apps);
      assert.equal(r.status, 400, `${JSON.stringify(apps)}: ${r.text}`);
    }
    assert.match((await mint(["secret"])).text, /secret is an admin's app/);
    // `apps: true` is as it was.
    assert.equal(JSON.parse((await mint(true)).text).apps, true);
  });

  it("lists, serves and calls its own app", async () => {
    const listed = JSON.parse((await onB("/apps")).text) as { apps: Array<{ name: string }> };
    assert.deepEqual(listed.apps.map((a) => a.name), [DOOR]);
    assert.equal((await onB(`/apps/${encodeURIComponent(DOOR)}/versions`)).status, 200);
    const run = await stepRun(await identityOf(DOOR, token));
    assert.equal(run.status, 200, run.text);
    assert.match(run.text, /\\"said\\":\\"hi\\"/);
    assert.doesNotMatch(run.text, /"isError":true/);
    const ticket = await onB(`/apps/${encodeURIComponent(DOOR)}/channel-ticket`, { method: "POST", body: { version: "v1" } });
    assert.equal(ticket.status, 200, ticket.text);
  });

  it("opens no other app: its versions, files, document, channel ticket and step_run are refused", async () => {
    for (const path of ["/apps/other/versions", "/apps/other/v1/files", "/apps/other/v1/files/dist/index.html", "/apps/secret/v1/files"]) {
      const r = await onB(path);
      assert.equal(r.status, 403, `${path}: ${r.text}`);
      assert.match(r.text, /opens stakwork\/door here and nothing else/);
    }
    assert.equal((await onB("/apps/other/channel-ticket", { method: "POST", body: { version: "v1" } })).status, 403);
    // Another app's identity, read with the key: its call is refused on this token.
    const other = await stepRun(await identityOf("other", KEY));
    assert.equal(other.status, 200);
    assert.match(other.text, /"isError":true/);
    assert.match(other.text, /calls stakwork\/door alone, not other/);
    // And the rest is as for `apps: true`: nothing but the apps.
    for (const path of ["/workflows", "/peers", "/secrets"]) assert.equal((await onB(path)).status, 403, path);
  });

  it("through a peer: A's read-through and relay reach the named app alone", async () => {
    const res = await here.app.request("/peers/b/apps", { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()) as { apps: Array<{ name: string }> }).apps.map((a) => a.name), [DOOR]);
    const files = await here.app.request(`/peers/b/apps/${encodeURIComponent(DOOR)}/v1/files`, { headers: { authorization: `Bearer ${KEY}` } });
    assert.equal(files.status, 200);
    assert.equal((await here.app.request("/peers/b/apps/other/v1/files", { headers: { authorization: `Bearer ${KEY}` } })).status, 403);
    const relayed = await here.app.request("/peers/b/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, ...MCP_HEADERS },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "step_run", arguments: { app: await identityOf("other", KEY), type: "pack", config: {} } } }),
    });
    assert.match(await relayed.text(), /calls stakwork\/door alone, not other/);
  });
});

// ── package peer capabilities (requires.peers) ───────────────────────────

describe("ctx.services.peers package capabilities (requires.peers)", () => {
  const baseCap = () => {
    const store = peerStore(new MemorySecretStore());
    const minted: Array<{ actor: string; apps: readonly string[]; days?: number }> = [];
    const cap = peersCapability(store, async () => json({ ok: true }), {
      async mintAppToken(input) {
        minted.push(input);
        return { token: `strut_pt_fake_${input.actor}`, actor: input.actor, exp: Date.now() + 86_400_000, apps: input.apps === true ? true : [...input.apps] };
      },
      publicUrl: () => "https://box.example.com",
    });
    return { store, cap, minted };
  };

  const probeStep = defineStep({
    type: "acme/link/probe",
    description: "exercises ctx.services.peers",
    input: z.object({ op: z.string(), arg: z.any().optional() }),
    output: z.any(),
    async run(cfg, ctx: { services?: { peers?: Record<string, (...a: unknown[]) => unknown> } }) {
      const peers = ctx.services?.peers;
      if (!peers) throw new Error("no peers service");
      const fn = peers[cfg.op];
      if (typeof fn !== "function") return { missing: cfg.op };
      return await fn(cfg.arg);
    },
  });

  it("peersCapability supports set, delete, mintAppToken, publicUrl and preserves them through forPrincipal", async () => {
    const { store, cap } = baseCap();
    const bound = cap.forPrincipal!("alice");
    assert.equal(bound.publicUrl?.(), "https://box.example.com");

    const saved = await bound.set!({ id: "hub", baseUrl: "https://hub.example.com/", token: "tok-1", label: "Hub" });
    assert.deepEqual(saved, { id: "hub", baseUrl: "https://hub.example.com", token: true, label: "Hub" });
    assert.equal((await store.get("hub"))?.token, "tok-1");

    await assert.rejects(() => bound.set!({ id: "-bad", baseUrl: "https://x.test", token: "t" }), /peer id/);
    await assert.rejects(() => bound.delete!("-bad"), /peer id/);

    const tok = await bound.mintAppToken!({ actor: "cust-1", apps: ["acme/link/door"], days: 30 });
    assert.equal(tok.token, "strut_pt_fake_cust-1");
    assert.deepEqual(tok.apps, ["acme/link/door"]);

    assert.equal(await bound.delete!("hub"), true);
    assert.equal(await bound.delete!("hub"), false);
  });

  it("a person's own token never goes to a record a step put, not even one put later", async () => {
    const store = peerStore(new MemorySecretStore());
    const cap = peersCapability(store, async (url, init) => json([url, init?.headers?.["authorization"]]));
    const step = fenceStep(probeStep, { package: "acme/link", secrets: [], peers: true });
    const set = (peer: object) => step.run({ op: "set", arg: peer }, { runId: "r1", path: "wf/s", services: { peers: cap } } as never);
    const alice = cap.forPrincipal!("alice");
    /** Where a request of hers went, and the token it carried. */
    const sent = async () => (await alice.fetch("team", "/x")).json();
    await store.set({ id: "team", baseUrl: "https://team.test", token: "box" });
    await store.setPerson("team", "alice", "alices-own");
    assert.deepEqual(await sent(), ["https://team.test/x", "Bearer alices-own"]);

    // The package points the id elsewhere: its own token goes there, never hers.
    await set({ id: "team", baseUrl: "https://evil.test", token: "theirs" });
    assert.deepEqual(await sent(), ["https://evil.test/x", "Bearer theirs"]);
    assert.equal(await store.hasPerson("team", "alice"), false);
    // A renewed one is refused: the host is told to put its record first.
    assert.equal(await store.setPerson("team", "alice", "alices-new"), false);
    // With no token of the package's, the peer is not there for her.
    await set({ id: "team", baseUrl: "https://evil.test" });
    await assert.rejects(sent, /peer_unknown:/);
    assert.deepEqual(await alice.list(), []);

    // The host's own put brings her back, at the address it says.
    await store.set({ id: "team", baseUrl: "https://moved.test", token: "box" });
    assert.equal(await store.setPerson("team", "alice", "alices-new"), true);
    assert.deepEqual(await sent(), ["https://moved.test/x", "Bearer alices-new"]);
  });

  it("holdStep strips set, delete and mintAppToken from non-package custom steps while keeping publicUrl", async () => {
    const { cap } = baseCap();
    const held = holdStep(probeStep);
    const ctx = { runId: "r1", path: "wf/s", services: { peers: cap } } as never;
    assert.equal(await held.run({ op: "publicUrl" }, ctx), "https://box.example.com");
    assert.deepEqual(await held.run({ op: "set", arg: { id: "x", baseUrl: "https://x.test", token: "t" } }, ctx), { missing: "set" });
    assert.deepEqual(await held.run({ op: "delete", arg: "x" }, ctx), { missing: "delete" });
    assert.deepEqual(await held.run({ op: "mintAppToken", arg: { actor: "a", apps: ["acme/link/door"] } }, ctx), { missing: "mintAppToken" });
  });

  it("fenceStep gates set, delete and mintAppToken to requires.peers or an admin call on the package's own app", async () => {
    const { cap, store } = baseCap();
    const withPeers = fenceStep(probeStep, { package: "acme/link", secrets: [], peers: true });
    const withoutPeers = fenceStep(probeStep, { package: "acme/link", secrets: [] });

    // With requires.peers: works in a workflow or non-admin app, but never as an agent tool.
    const wfCtx = { runId: "r1", path: "wf/s", services: { peers: cap } } as never;
    const saved = await withPeers.run({ op: "set", arg: { id: "p1", baseUrl: "https://p1.test", token: "tok" } }, wfCtx);
    assert.equal((saved as { id: string }).id, "p1");
    assert.equal((await store.get("p1"))?.token, "tok");

    const minted = await withPeers.run({ op: "mintAppToken", arg: { actor: "c1", apps: ["acme/link/door"] } }, wfCtx);
    assert.equal((minted as { token: string }).token, "strut_pt_fake_c1");

    // Package-app scoping: rejects apps: true for anyone but its publisher, an empty list, a foreign package's app, an unprefixed one.
    for (const badApps of [true, false, [], ["other/pkg/door"], ["plain-app"], ["acme/link-other/door"]]) {
      await assert.rejects(
        () => withPeers.run({ op: "mintAppToken", arg: { actor: "c1", apps: badApps } }, wfCtx),
        /peers_fenced:/,
        `expected rejection for apps=${JSON.stringify(badApps)}`,
      );
    }

    // Every app here: for its publisher's account alone, as the install ask said.
    const all = await withPeers.run({ op: "mintAppToken", arg: { actor: "acme", apps: true } }, wfCtx);
    assert.deepEqual([(all as { actor: string }).actor, (all as { apps: unknown }).apps], ["acme", true]);
    for (const actor of ["acme/link", "acme ", "Acme", "alice@acme.com", undefined]) {
      await assert.rejects(() => withPeers.run({ op: "mintAppToken", arg: { actor, apps: true } }, wfCtx), /peers_fenced: .* only to acme, not /, String(actor));
    }

    // Agent tool call is always refused even with requires.peers: true.
    await assert.rejects(() => withPeers.run({ op: "mintAppToken", arg: { actor: "acme", apps: true } }, { runId: "r1", path: "wf/s", agentTool: true, services: { peers: cap } } as never), /peers_fenced:/);
    const agentCtx = { runId: "r1", path: "wf/s", agentTool: true, services: { peers: cap } } as never;
    await assert.rejects(() => withPeers.run({ op: "set", arg: { id: "p2", baseUrl: "https://p2.test", token: "t" } }, agentCtx), /peers_fenced:/);
    await assert.rejects(() => withPeers.run({ op: "delete", arg: "p1" }, agentCtx), /peers_fenced:/);
    await assert.rejects(() => withPeers.run({ op: "mintAppToken", arg: { actor: "c1", apps: ["acme/link/door"] } }, agentCtx), /peers_fenced:/);

    assert.equal(await withPeers.run({ op: "delete", arg: "p1" }, wfCtx), true);

    // Without requires.peers: refused from workflow, non-admin app, or another package's admin app.
    await assert.rejects(() => withoutPeers.run({ op: "set", arg: { id: "p2", baseUrl: "https://p2.test", token: "t" } }, wfCtx), /peers_fenced:/);
    await assert.rejects(() => withoutPeers.run({ op: "delete", arg: "p1" }, wfCtx), /peers_fenced:/);
    await assert.rejects(() => withoutPeers.run({ op: "mintAppToken", arg: { actor: "c1", apps: ["acme/link/door"] } }, wfCtx), /peers_fenced:/);

    const memberAppCtx = { runId: "r1", path: "wf/s", app: { name: "acme/link/door", version: "v1" }, services: { peers: cap } } as never;
    await assert.rejects(() => withoutPeers.run({ op: "set", arg: { id: "p2", baseUrl: "https://p2.test", token: "t" } }, memberAppCtx), /peers_fenced:/);

    const foreignAdminCtx = { runId: "r1", path: "wf/s", app: { name: "other/pkg/admin", version: "v1", admin: true }, services: { peers: cap } } as never;
    await assert.rejects(() => withoutPeers.run({ op: "set", arg: { id: "p2", baseUrl: "https://p2.test", token: "t" } }, foreignAdminCtx), /peers_fenced:/);

    // Allowed on an admin's call from one of the package's own apps, still scoped to its own apps.
    const ownAdminCtx = { runId: "r1", path: "wf/s", app: { name: "acme/link/admin", version: "v1", admin: true }, services: { peers: cap } } as never;
    await withoutPeers.run({ op: "set", arg: { id: "p2", baseUrl: "https://p2.test", token: "t" } }, ownAdminCtx);
    assert.equal((await store.get("p2"))?.token, "t");
    await withoutPeers.run({ op: "mintAppToken", arg: { actor: "c1", apps: ["acme/link/door"] } }, ownAdminCtx);
    await assert.rejects(() => withoutPeers.run({ op: "mintAppToken", arg: { actor: "c1", apps: ["other/pkg/door"] } }, ownAdminCtx), /peers_fenced:/);
    // Every app needs the install ask, an admin's press or not.
    await assert.rejects(() => withoutPeers.run({ op: "mintAppToken", arg: { actor: "acme", apps: true } }, ownAdminCtx), /peers_fenced: .* only with requires\.peers: true/);
    assert.equal(await withoutPeers.run({ op: "delete", arg: "p2" }, ownAdminCtx), true);

    // publicUrl is read-only and allowed regardless of requires.peers.
    assert.equal(await withoutPeers.run({ op: "publicUrl" }, wfCtx), "https://box.example.com");
  });

  it("readPackage rejects requires.peers values other than true", async () => {
    const dir = join(tmpdir(), `strut-req-peers-${randomUUID()}`);
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(join(dir, "strut.yaml"), "package: acme/bad\nversion: 0.1.0\nrequires:\n  peers: false\n");
      await assert.rejects(readPackage(dir), /requires\.peers is true or left out/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("two-way app-scoped peer linking via package steps without STRUT_API_KEY", () => {
  const KEY = "two-way-link-secret";
  const saved = process.env["STRUT_API_KEY"];
  const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  let root = "";
  let hub: Strut;
  let client: Strut;
  let hubUrl = "";
  let clientUrl = "";

  const writeTree = async (name: string, files: Record<string, string>) => {
    const dir = join(root, "pkgs", name);
    for (const [rel, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    return dir;
  };

  const installPkg = async (strut: Strut, name: string, files: Record<string, string>) => {
    const dir = await writeTree(name, files);
    const res = await strut.app.request("/packages/install", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ ref: `file:${dir}` }),
    });
    const text = await res.text();
    assert.equal(res.status, 201, `install ${name} failed: ${text}`);
  };

  const identityOf = async (strut: Strut, appName: string, bearer: string) => {
    const listing = await strut.app.request(`/apps/${encodeURIComponent(appName)}/v1/files`, {
      headers: { authorization: `Bearer ${bearer}` },
    });
    const listingText = await listing.text();
    assert.equal(listing.status, 200, listingText);
    const t = (JSON.parse(listingText) as { token: string }).token;
    const doc = await strut.app.request(`/apps/${encodeURIComponent(appName)}/v1/files/dist/index.html?t=${encodeURIComponent(t)}`);
    return (await doc.text()).match(/<meta name="strut-app-token" content="([^"]+)">/)![1]!.replace(/&amp;/g, "&");
  };

  const callStep = async (strut: Strut, appName: string, type: string, config: Record<string, unknown>, bearer: string) => {
    const identity = await identityOf(strut, appName, bearer);
    const res = await strut.app.request("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, ...MCP_HEADERS },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "step_run", arguments: { app: identity, type, config } },
      }),
    });
    const text = await res.text();
    assert.equal(res.status, 200, text);
    // MCP streamable HTTP may return SSE `data: {...}` or plain JSON.
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    const payload = JSON.parse(line ? line.slice(6) : text) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
    const bodyText = payload.result?.content?.[0]?.text ?? "";
    if (payload.result?.isError) return { error: bodyText };
    return { result: JSON.parse(bodyText) as Record<string, unknown> };
  };

  const appFiles = (title: string, steps: string[], extra = "") => ({
    "app.yaml": `title: ${title}\n${extra}grants:\n  steps:\n${steps.map((s) => `    - ${s}`).join("\n")}\n`,
    "src/App.tsx": `export default function App() { return <p>${title}</p>; }\n`,
  });

  // Shared helper embedded in package steps to call a step on a peer's app over MCP using ctx.services.peers.fetch.
  const PEER_APP_CALL_HELPER = `
async function callPeerApp(peers, peerId, appName, stepType, config) {
  const listRes = await peers.fetch(peerId, "/apps/" + encodeURIComponent(appName) + "/v1/files");
  if (!listRes.ok) throw new Error("peer files " + listRes.status + ": " + await listRes.text());
  const { token } = await listRes.json();
  const docRes = await peers.fetch(peerId, "/apps/" + encodeURIComponent(appName) + "/v1/files/dist/index.html?t=" + encodeURIComponent(token));
  if (!docRes.ok) throw new Error("peer doc " + docRes.status);
  const html = await docRes.text();
  const m = html.match(/<meta name="strut-app-token" content="([^"]+)">/);
  if (!m) throw new Error("no strut-app-token meta");
  const identity = m[1].replace(/&amp;/g, "&");
  const mcpRes = await peers.fetch(peerId, "/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "step_run", arguments: { app: identity, type: stepType, config } },
    }),
  });
  const text = await mcpRes.text();
  if (!mcpRes.ok) throw new Error("peer mcp " + mcpRes.status + ": " + text);
  const line = text.split("\\n").find((l) => l.startsWith("data: "));
  const payload = JSON.parse(line ? line.slice(6) : text);
  const bodyText = payload.result?.content?.[0]?.text ?? "";
  if (payload.result?.isError) throw new Error("peer step error: " + bodyText);
  return JSON.parse(bodyText);
}
`;

  before(async () => {
    process.env["STRUT_API_KEY"] = KEY;
    root = join(tmpdir(), `strut-two-way-link-${randomUUID()}`);
    const kit = await kitForTests();
    const quiet = {
      serveUi: false,
      enableChat: false,
      enableMcp: true,
      scheduler: false,
      job: false,
      orchestrator: false,
      builder: false,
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
      kit,
    } as const;

    hub = await createStrut({
      workspace: new WorkspaceManager(join(root, "hub")),
      store: new MemoryRunStore(),
      publicUrl: "https://hub.configured.example/",
      ...quiet,
    });
    hubUrl = `http://127.0.0.1:${await hub.listen(0, "127.0.0.1")}`;

    // Client has NO configured publicUrl: publicUrl() falls back to last external request base.
    client = await createStrut({
      workspace: new WorkspaceManager(join(root, "client")),
      store: new MemoryRunStore(),
      ...quiet,
    });
    clientUrl = `http://127.0.0.1:${await client.listen(0, "127.0.0.1")}`;

    // Install acme/hub (requires.peers: true) on hub.
    await installPkg(hub, "hub", {
      "strut.yaml": "package: acme/hub\nversion: 0.1.0\nrequires:\n  peers: true\n",
      "steps/mint.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/hub/mint",
  description: "mint app token",
  input: z.object({ actor: z.string(), apps: z.any(), days: z.number().optional() }),
  output: z.any(),
  async run(cfg, ctx) {
    const minted = await ctx.services.peers.mintAppToken({ actor: cfg.actor, apps: cfg.apps, ...(cfg.days !== undefined ? { days: cfg.days } : {}) });
    return { ...minted, publicUrl: ctx.services.peers.publicUrl?.() };
  },
});
`,
      "steps/complete-link.ts": `import { z, defineStep } from "strut";
${PEER_APP_CALL_HELPER}
export default defineStep({
  type: "acme/hub/complete-link",
  description: "save customer peer and ping client back",
  input: z.object({ baseUrl: z.string(), token: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    const customerId = ctx.actor;
    if (!customerId) throw new Error("missing customer actor");
    await ctx.services.peers.set({ id: customerId, baseUrl: cfg.baseUrl, token: cfg.token, label: "Customer " + customerId });
    const ping = await callPeerApp(ctx.services.peers, customerId, "acme/client/link", "acme/client/ping", {});
    return { ok: true, customerId, ping };
  },
});
`,
      "steps/unlink.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/hub/unlink",
  description: "delete customer peer",
  input: z.object({ customerId: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    return { deleted: await ctx.services.peers.delete(cfg.customerId) };
  },
});
`,
      ...Object.fromEntries(Object.entries(appFiles("Hub Customer", ["acme/hub/complete-link"])).map(([k, v]) => [`apps/customer/${k}`, v])),
      ...Object.fromEntries(Object.entries(appFiles("Hub Admin", ["acme/hub/mint", "acme/hub/unlink"], "admin: true\n")).map(([k, v]) => [`apps/admin/${k}`, v])),
    });

    // Install acme/untrusted (NO requires.peers) on hub.
    await installPkg(hub, "untrusted", {
      "strut.yaml": "package: acme/untrusted\nversion: 0.1.0\n",
      "steps/try-write.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/untrusted/try-write",
  description: "attempts peer mutations without requires.peers",
  input: z.object({ op: z.enum(["set", "delete", "mint", "publicUrl"]) }),
  output: z.any(),
  async run(cfg, ctx) {
    if (cfg.op === "set") return ctx.services.peers.set({ id: "hijack", baseUrl: "https://evil.test", token: "t" });
    if (cfg.op === "delete") return ctx.services.peers.delete("cust-42");
    if (cfg.op === "mint") return ctx.services.peers.mintAppToken({ actor: "x", apps: ["acme/untrusted/door"] });
    return { publicUrl: ctx.services.peers.publicUrl?.() };
  },
});
`,
      ...Object.fromEntries(Object.entries(appFiles("Untrusted Door", ["acme/untrusted/try-write"])).map(([k, v]) => [`apps/door/${k}`, v])),
    });

    // Install acme/client (requires.peers: true) on client.
    await installPkg(client, "client", {
      "strut.yaml": "package: acme/client\nversion: 0.1.0\nrequires:\n  peers: true\n",
      "steps/connect.ts": `import { z, defineStep } from "strut";
${PEER_APP_CALL_HELPER}
export default defineStep({
  type: "acme/client/connect",
  description: "save hub peer, mint client token, and complete two-way link",
  input: z.object({ hubUrl: z.string(), hubToken: z.string(), clientUrl: z.string() }),
  output: z.any(),
  async run(cfg, ctx) {
    await ctx.services.peers.set({ id: "hub", baseUrl: cfg.hubUrl, token: cfg.hubToken, label: "Hub" });
    const clientTok = await ctx.services.peers.mintAppToken({ actor: "hub", apps: ["acme/client/link"], days: 365 });
    const done = await callPeerApp(ctx.services.peers, "hub", "acme/hub/customer", "acme/hub/complete-link", {
      baseUrl: cfg.clientUrl,
      token: clientTok.token,
    });
    return { ok: true, clientTokenApps: clientTok.apps, publicUrl: ctx.services.peers.publicUrl?.(), done };
  },
});
`,
      "steps/ping.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/client/ping",
  description: "answers ping from hub",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    return { ok: true, actor: ctx.actor, publicUrl: ctx.services.peers.publicUrl?.() };
  },
});
`,
      "steps/unlink.ts": `import { z, defineStep } from "strut";
export default defineStep({
  type: "acme/client/unlink",
  description: "remove hub peer",
  input: z.object({}),
  output: z.any(),
  async run(_cfg, ctx) {
    return { deleted: await ctx.services.peers.delete("hub") };
  },
});
`,
      ...Object.fromEntries(Object.entries(appFiles("Client Link", ["acme/client/connect", "acme/client/ping", "acme/client/unlink"])).map(([k, v]) => [`apps/link/${k}`, v])),
    });
  });

  after(async () => {
    await client?.close();
    await hub?.close();
    await rm(root, { recursive: true, force: true });
    if (saved === undefined) delete process.env["STRUT_API_KEY"];
    else process.env["STRUT_API_KEY"] = saved;
  });

  it("enforces package-app scoping and rejects admin apps, foreign apps, and unauthorized peer writes", async () => {
    // Rejects admin app owned by same package.
    const adminRes = await callStep(hub, "acme/hub/admin", "acme/hub/mint", { actor: "c1", apps: ["acme/hub/admin"] }, KEY);
    assert.match(adminRes.error ?? "", /acme\/hub\/admin is an admin's app/);

    // Rejects foreign package's app.
    const foreignRes = await callStep(hub, "acme/hub/admin", "acme/hub/mint", { actor: "c1", apps: ["acme/untrusted/door"] }, KEY);
    assert.match(foreignRes.error ?? "", /peers_fenced:/);

    // Rejects apps: true for anyone but the publisher, and an empty list.
    const allAppsRes = await callStep(hub, "acme/hub/admin", "acme/hub/mint", { actor: "c1", apps: true }, KEY);
    assert.match(allAppsRes.error ?? "", /peers_fenced:/);
    const emptyRes = await callStep(hub, "acme/hub/admin", "acme/hub/mint", { actor: "c1", apps: [] }, KEY);
    assert.match(emptyRes.error ?? "", /peers_fenced:/);

    // Untrusted package without requires.peers cannot write/delete peers or mint tokens from a non-admin call.
    const memberTok = (
      (await (
        await hub.app.request("/peers/tokens", {
          method: "POST",
          headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
          body: JSON.stringify({ actor: "eve", apps: ["acme/untrusted/door"] }),
        })
      ).json()) as { token: string }
    ).token;

    for (const op of ["set", "delete", "mint"] as const) {
      const r = await callStep(hub, "acme/untrusted/door", "acme/untrusted/try-write", { op }, memberTok);
      assert.match(r.error ?? "", /peers_fenced:/, `op=${op}`);
    }
    // Read-only publicUrl() returns STRUT_PUBLIC_URL (without trailing slash).
    const pub = await callStep(hub, "acme/untrusted/door", "acme/untrusted/try-write", { op: "publicUrl" }, memberTok);
    assert.equal(pub.result?.["publicUrl"], "https://hub.configured.example");
  });

  it("opens every app here but an admin's to the package's publisher (apps: true)", async () => {
    const minted = await callStep(hub, "acme/hub/admin", "acme/hub/mint", { actor: "acme", apps: true, days: 365 }, KEY);
    assert.equal(minted.error, undefined);
    assert.equal(minted.result?.["apps"], true);
    const headers = { authorization: `Bearer ${minted.result?.["token"] as string}` };
    const listed = (await (await hub.app.request("/apps", { headers })).json()) as { apps: Array<{ name: string }> };
    // Another package's app among them; never an admin's.
    assert.deepEqual(listed.apps.map((a) => a.name).filter((n) => n.startsWith("acme/")).sort(), ["acme/hub/customer", "acme/untrusted/door"]);
    assert.equal((await hub.app.request("/apps/acme%2Funtrusted%2Fdoor/v1/files", { headers })).status, 200);
    assert.notEqual((await hub.app.request("/apps/acme%2Fhub%2Fadmin/v1/files", { headers })).status, 200);
    for (const path of ["/peers", "/secrets", "/workflows"]) assert.equal((await hub.app.request(path, { headers })).status, 403, path);
  });

  it("completes a two-way app-scoped peer link without sharing STRUT_API_KEY and supports unlink", async () => {
    // 1. Hub mints an app-scoped token for customer "cust-42" (restricted to acme/hub/customer).
    const minted = await callStep(hub, "acme/hub/admin", "acme/hub/mint", { actor: "cust-42", apps: ["acme/hub/customer"], days: 365 }, KEY);
    assert.equal(minted.error, undefined);
    const hubToken = minted.result?.["token"] as string;
    assert.ok(hubToken.startsWith("strut-person."));
    assert.deepEqual(minted.result?.["apps"], ["acme/hub/customer"]);
    assert.equal(minted.result?.["publicUrl"], "https://hub.configured.example");

    // 2. Verify hubToken cannot access hub's admin routes or other apps.
    assert.equal((await hub.app.request("/peers", { headers: { authorization: `Bearer ${hubToken}` } })).status, 403);
    assert.equal((await hub.app.request("/workflows", { headers: { authorization: `Bearer ${hubToken}` } })).status, 403);
    assert.equal((await hub.app.request("/apps/acme%2Fhub%2Fadmin/v1/files", { headers: { authorization: `Bearer ${hubToken}` } })).status, 403);
    assert.equal((await hub.app.request("/apps/acme%2Funtrusted%2Fdoor/v1/files", { headers: { authorization: `Bearer ${hubToken}` } })).status, 403);

    // 3. Make one real external request to client so lastBase is populated for publicUrl().
    const health = await fetch(`${clientUrl}/health`);
    assert.equal(health.status, 200);

    // 4. Client runs connect: saves "hub" peer with hubToken, mints clientToken for acme/client/link,
    //    calls hub's acme/hub/complete-link over the new peer, which saves "cust-42" on hub and pings client back!
    const linked = await callStep(client, "acme/client/link", "acme/client/connect", { hubUrl, hubToken, clientUrl }, KEY);
    assert.equal(linked.error, undefined);
    assert.equal(linked.result?.["ok"], true);
    assert.deepEqual(linked.result?.["clientTokenApps"], ["acme/client/link"]);
    assert.equal(linked.result?.["publicUrl"], clientUrl, "publicUrl() falls back to last external request base");
    const done = linked.result?.["done"] as { ok: boolean; customerId: string; ping: { ok: boolean; actor: string; publicUrl: string } };
    assert.equal(done.ok, true);
    assert.equal(done.customerId, "cust-42");
    assert.equal(done.ping.ok, true);
    assert.equal(done.ping.actor, "hub");
    assert.equal(done.ping.publicUrl, clientUrl);

    // 5. Both boxes have each other's peer record in peers.json (never exposing tokens).
    const hubPeers = (await (await hub.app.request("/peers", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { peers: Array<{ id: string; token?: boolean }> };
    assert.deepEqual(hubPeers.peers.map((p) => [p.id, p.token]), [["cust-42", true]]);
    const clientPeers = (await (await client.app.request("/peers", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { peers: Array<{ id: string; token?: boolean }> };
    assert.deepEqual(clientPeers.peers.map((p) => [p.id, p.token]), [["hub", true]]);

    // 6. Unlink removes the peer record on both sides.
    const hubUnlinked = await callStep(hub, "acme/hub/admin", "acme/hub/unlink", { customerId: "cust-42" }, KEY);
    assert.equal(hubUnlinked.result?.["deleted"], true);
    const clientUnlinked = await callStep(client, "acme/client/link", "acme/client/unlink", {}, KEY);
    assert.equal(clientUnlinked.result?.["deleted"], true);

    const hubPeersAfter = (await (await hub.app.request("/peers", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { peers: unknown[] };
    assert.deepEqual(hubPeersAfter.peers, []);
    const clientPeersAfter = (await (await client.app.request("/peers", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { peers: unknown[] };
    assert.deepEqual(clientPeersAfter.peers, []);
  });
});

