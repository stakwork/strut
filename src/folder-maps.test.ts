/**
 * What the modules keep by a strut's data folder (src/folder-maps.ts) is
 * forgotten when the last strut over that folder closes: a process that
 * opens and closes thousands of struts (an eval's samples) keeps none.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStrut } from "./createStrut.js";
import { createRegistry } from "./steps/registry.js";
import { WorkspaceManager } from "./workspace.js";
import { MemoryObjectStore } from "./object-store.js";
import { holdFolder, keysUnder, perFolder } from "./folder-maps.js";

type Strut = Awaited<ReturnType<typeof createStrut>>;

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function boot(dir: string): Promise<Strut> {
  const strut = await createStrut({
    workspace: new WorkspaceManager(dir),
    registry: await createRegistry([]),
    // A bucket, so a job's open is remembered (`opened`, `marked`) as on a box with one.
    archive: { objects: new MemoryObjectStore(), prefix: "box", label: "memory" },
    serveUi: false,
    enableChat: false,
    scheduler: false,
  });
  await strut.workspace.publishWorkflow("turn", "v1", {
    steps: [
      { id: "dir", type: "job/dir", config: {} },
      { id: "out", type: "pack", config: { text: "done" } },
    ],
  });
  return strut;
}

/** A sample's worth of use: a job's turn, its updates read, the jobs and the proposals listed. */
async function use(strut: Strut, job: string): Promise<void> {
  const res = await strut.app.request("/workflows/turn/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ job, input: {} }),
  });
  assert.equal(res.status, 202, await res.clone().text());
  const { runId } = (await res.json()) as { runId: string };
  let status = "";
  for (let i = 0; i < 200 && status !== "success"; i++) {
    status = ((await (await strut.app.request(`/workflows/turn/runs/${runId}`)).json()) as { status: string }).status;
    if (status === "error") assert.fail(`the job's turn failed`);
    if (status !== "success") await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(status, "success");
  for (const path of [`/jobs/${job}/updates`, "/jobs", "/proposals"]) assert.equal((await strut.app.request(path)).status, 200, path);
}

const TOUCHED = ["jobs.indexing", "jobs.jobArchives", "jobs.jobFeeds", "jobs.marked", "jobs.opened", "proposals.indexes", "rooms.registries"];

describe("a closed strut's folder", () => {
  it("is in none of the modules' maps once the strut closes", async () => {
    for (let i = 0; i < 3; i++) {
      const dir = await mkdtemp(join(tmpdir(), "strut-folder-maps-"));
      dirs.push(dir);
      const strut = await boot(dir);
      await use(strut, `j${i}`);
      assert.deepEqual(Object.keys(keysUnder(dir)).sort(), TOUCHED, "the strut touched each map");
      await strut.close();
      assert.deepEqual(keysUnder(dir), {});
    }
  });

  it("stays while another strut over the same folder is open, and goes with the last", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-folder-maps-"));
    dirs.push(dir);
    const first = await boot(dir);
    const second = await boot(dir);
    await use(first, "j1");
    const kept = keysUnder(dir);
    await first.close();
    assert.deepEqual(keysUnder(dir), kept, "the second strut's folder keeps its entries");
    await use(second, "j2");
    await second.close();
    assert.deepEqual(keysUnder(dir), {});
  });

  it("leaves what is under a folder inside it that another strut still has open; a release counts once", () => {
    const m = perFolder("test.nested", new Set<string>());
    const outer = holdFolder("/folder-maps/outer");
    const inner = holdFolder("/folder-maps/outer/inner");
    const again = holdFolder("/folder-maps/outer");
    m.add("/folder-maps/outer/jobs/a").add("/folder-maps/outer/inner/jobs/b").add("/elsewhere/c");
    outer();
    outer();
    assert.equal(m.size, 3, "the second strut over the outer folder still has it");
    again();
    assert.deepEqual([...m], ["/folder-maps/outer/inner/jobs/b", "/elsewhere/c"]);
    inner();
    assert.deepEqual([...m], ["/elsewhere/c"]);
  });
});
