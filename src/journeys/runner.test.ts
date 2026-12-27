import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newestApp, specJourney } from "./runner.js";
import type { WorkspaceStore } from "../workspace.js";

describe("a journey the app does not hold, and the app it plays", () => {
  it("a spec reads as one journey of its own name, with the app's personas", async () => {
    const dir = await mkdtemp(join(tmpdir(), "spec-journey-"));
    try {
      await mkdir(join(dir, "journeys"), { recursive: true });
      await writeFile(join(dir, "journeys", "personas.yaml"), "cook: { actor: cook@test }\n");
      const spec = ["claim: Tapping Add one twice shows Count 2", "steps:", "  - open: .", "  - as: cook", "  - tap: Add one", ""].join("\n");
      const { journeys, personas } = await specJourney(dir, "counts", spec);
      assert.deepEqual(journeys.map((j) => [j.name, j.claim]), [["counts", "Tapping Add one twice shows Count 2"]]);
      assert.equal(personas["cook"]?.actor, "cook@test", "the app's own persona serves it");
      await assert.rejects(specJourney(dir, "broken", "claim: x\nsteps:\n  - fly: away\n"), /fly/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("with no app named, the newest app here by when it was first published", async () => {
    const created: Record<string, string> = { "strut/jamie": "2026-12-01T00:00:00Z", counter: "2026-12-27T10:00:00Z", older: "2026-12-20T00:00:00Z" };
    const workspace = {
      listApps: async () => Object.keys(created).map((name) => ({ name })),
      getApp: async (name: string) => ({ name, createdAt: created[name] }),
    } as unknown as WorkspaceStore;
    assert.equal(await newestApp({ workspace }), "counter");
    const empty = { listApps: async () => [], getApp: async () => null } as unknown as WorkspaceStore;
    await assert.rejects(newestApp({ workspace: empty }), /no app on this server/);
  });
});
