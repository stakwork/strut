import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AnyStepDef, StepContext } from "../core.js";
import { Recorder } from "./recorded.js";

describe("a journey's recorded model calls", () => {
  let root: string | undefined;
  after(async () => root && rm(root, { recursive: true, force: true }));

  it("full mode runs the real step with model keys alone and records it by place; free mode answers from the recording, and a missing one says so", async () => {
    root = await mkdtemp(join(tmpdir(), "strut-journey-rec-"));
    const file = join(root, "app", "send.json");
    const seen: Array<{ key?: string; other?: string; principal?: string }> = [];
    const llm = {
      type: "llm",
      run: async (cfg: { prompt: string }, ctx: StepContext<{ secrets: { get(n: string): Promise<string | undefined> } }>) => {
        seen.push({ key: await ctx.services.secrets.get("ANTHROPIC_API_KEY"), other: await ctx.services.secrets.get("GITHUB_TOKEN"), ...(ctx.principal ? { principal: ctx.principal } : {}) });
        return { text: `read: ${cfg.prompt}`, cost: 0.03 };
      },
    } as unknown as AnyStepDef;
    const live = { get: async (n: string) => ({ ANTHROPIC_API_KEY: "sk-live", GITHUB_TOKEN: "ghp-live" } as Record<string, string>)[n] };
    const ctx = (path: string) => ({ path, runId: "r", services: { secrets: { get: async () => undefined } } }) as unknown as StepContext<unknown>;

    const full = await Recorder.open(file, "full", { secrets: live, principal: "ann" });
    const wrapped = full.wrap({ llm })["llm"]!;
    assert.deepEqual(await wrapped.run({ prompt: "page 1 at 10:02" }, ctx("scan/read")), { text: "read: page 1 at 10:02", cost: 0.03 });
    await wrapped.run({ prompt: "page 2" }, ctx("scan/read"));
    await full.save();
    assert.deepEqual(seen, [{ key: "sk-live", other: undefined, principal: "ann" }, { key: "sk-live", other: undefined, principal: "ann" }]);
    assert.equal(full.cost, 0.06);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(file, "utf8")).calls), ["scan/read#0", "scan/read#1"]);

    const free = await Recorder.open(file, "free");
    const replay = free.wrap({ llm })["llm"]!;
    // Another time in the prompt: the place is the same, so the answer is.
    assert.deepEqual(await replay.run({ prompt: "page 1 at 11:40" }, ctx("scan/read")), { text: "read: page 1 at 10:02", cost: 0.03 });
    await replay.run({ prompt: "x" }, ctx("scan/read"));
    await assert.rejects(replay.run({ prompt: "x" }, ctx("scan/read")) as Promise<unknown>, /needs_recording: .*scan\/read#2/);
    assert.deepEqual(free.missing, ["scan/read#2"]);
    assert.equal(seen.length, 2, "free mode never ran the step");
  });
});
