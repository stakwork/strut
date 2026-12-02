import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { FileRunStore, RunLogUnreadableError } from "./store.js";
import { createVerifier } from "./verify.js";

describe("getRunEvents streaming + unreadable logs", () => {
  let dir: string;
  let store: FileRunStore;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "strut-log-"));
    store = new FileRunStore(dir);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const logPath = (id: string) => join((store as any).runDir("wf", id), "events.jsonl");

  it("streams many lines, skipping blank and corrupt ones", async () => {
    await mkdir((store as any).runDir("wf", "r1"), { recursive: true });
    const lines: string[] = [];
    for (let i = 0; i < 20000; i++) {
      lines.push(JSON.stringify({ type: "x", i, pad: "p".repeat(100) }));
      if (i % 5000 === 0) lines.push("", "{corrupt");
    }
    await writeFile(logPath("r1"), lines.join("\r\n") + "\n");
    const events = await store.getRunEvents("wf", "r1");
    assert.equal(events.length, 20000);
    assert.equal(events[19999]!["i"], 19999);
  });

  it("throws RunLogUnreadableError on a read failure, [] when missing", async () => {
    await mkdir(logPath("r2"), { recursive: true }); // a directory: EISDIR
    await assert.rejects(store.getRunEvents("wf", "r2"), (e) => e instanceof RunLogUnreadableError && e.runId === "r2" && /bytes/.test(e.message));
    assert.deepEqual(await store.getRunEvents("wf", "nope"), []);
  });

  it("verify skips 'log-unreadable' (not 'unknown-run') and keeps unknown-run for a missing run", async () => {
    await mkdir(logPath("r3"), { recursive: true });
    const v = createVerifier({ graph: {} as any, store, workspace: {} as any, getRegistry: async () => ({}), services: () => ({}) } as any);
    const bad = await v.verifyRun("wf", "r3");
    assert.equal(bad.skipped, "log-unreadable");
    assert.match(bad.reason ?? "", /bytes/);
    const missing = await v.verifyRun("wf", "ghost");
    assert.equal(missing.skipped, "unknown-run");
  });
});
