import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPeerJobs, peerJobsPath, readPeerJob, type PeerJob, type PeerJobState } from "./peer-jobs.js";
import type { PeersCapability } from "./peers.js";
import type { WakeEnd } from "./wake.js";

const job = (over: Partial<PeerJob> = {}): PeerJob => ({ session: "c-1", peer: "dev", workflow: "job", runId: "r1", job: "j-1", since: new Date().toISOString(), ...over });
const end: WakeEnd = { runId: "r1", workflow: "job", job: "j-1", status: "success", text: "Done.", artifacts: [], source: "dev" };

describe("waiting for jobs on another strut", () => {
  let dir = "";
  beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "peer-jobs-"))));
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  const until = async (is: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 500; i++) {
      if (await is()) return;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("it never happened");
  };
  const onFile = async () => JSON.parse(await readFile(peerJobsPath(dir), "utf-8")) as PeerJob[];
  const boot = (read: () => Promise<PeerJobState>, now?: () => number) => {
    const ended: Array<[string, WakeEnd]> = [];
    const jobs = createPeerJobs({ dataDir: dir, read, ended: async (s, e) => void ended.push([s, e]), every: () => 1, ...(now ? { now } : {}) });
    return { jobs, ended };
  };

  it("asks until the run ended, through a server it cannot reach, hands the end over once and forgets it", async () => {
    const answers: Array<() => PeerJobState> = [() => "running", () => { throw new Error("offline"); }, () => "running", () => end];
    let asked = 0;
    const { jobs, ended } = boot(async () => answers[Math.min(asked++, 3)]!());
    await jobs.follow([job()]);
    await until(async () => ended.length > 0 && !(await onFile()).length);
    assert.deepEqual(ended, [["c-1", end]]);
    assert.equal(asked, 4);
    jobs.stop();
  });

  it("a restart goes on waiting", async () => {
    const before = boot(async () => "running");
    await before.jobs.follow([job()]);
    before.jobs.stop();
    const after = boot(async () => end);
    await after.jobs.start();
    await until(async () => after.ended.length > 0 && !(await onFile()).length);
    after.jobs.stop();
  });

  it("a job gone from the server, or with no end in a week, is let go with no wake", async () => {
    for (const [state, now] of [["gone", undefined], ["running", () => Date.now() + 8 * 24 * 3600_000]] as const) {
      const { jobs, ended } = boot(async () => state, now);
      await jobs.follow([job()]);
      await until(async () => !(await onFile()).length);
      assert.deepEqual(ended, []);
      jobs.stop();
    }
  });

  it("reads a run: gone by strut's own 404 alone, never a proxy's while the server restarts", async () => {
    const peer = (status: number, body: string): PeersCapability => ({ list: async () => [], self: async () => undefined, fetch: async () => new Response(body, { status }) });
    const refs = async () => undefined;
    assert.equal(await readPeerJob(peer(404, '{"error":"Run \\"r1\\" not found"}'), job(), refs), "gone");
    await assert.rejects(readPeerJob(peer(404, "404 page not found"), job(), refs), /answered 404/);
    await assert.rejects(readPeerJob(peer(502, "bad gateway"), job(), refs), /answered 502/);
    assert.equal(await readPeerJob(peer(200, '{"status":"running","partial":true}'), job(), refs), "running");
    assert.deepEqual(await readPeerJob(peer(200, '{"status":"error","error":{"message":"boom"},"title":"Alerts"}'), job(), refs), { runId: "r1", workflow: "job", job: "j-1", title: "Alerts", status: "error", error: "boom", artifacts: [], source: "dev" });
  });
});
