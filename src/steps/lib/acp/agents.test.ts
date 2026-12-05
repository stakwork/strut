import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import agentsStep, { onPath } from "./agents.js";

describe("acp/agents", () => {
  it("lists every preset with the title a person reads", async () => {
    const out = (await agentsStep.run({}, { services: {} } as any)) as { agents: Array<{ name: string; title: string; available: boolean }> };
    assert.deepEqual(
      out.agents.map((a) => [a.name, a.title]),
      [
        ["claude", "Claude Code"],
        ["codex", "Codex"],
        ["goose", "Goose"],
        ["gemini", "Gemini CLI"],
        ["opencode", "opencode"],
      ],
    );
  });

  it("in container mode, the pinned agents are the ones that can start", async () => {
    const out = (await agentsStep.run({}, { services: { sandboxFor: () => undefined } } as any)) as { agents: Array<{ name: string; available: boolean }> };
    assert.deepEqual(Object.fromEntries(out.agents.map((a) => [a.name, a.available])), { claude: true, codex: true, goose: false, gemini: true, opencode: true });
  });

  it("onPath: an executable file in one of PATH's folders, never a folder or a file that does not run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strut-acp-agents-"));
    try {
      await writeFile(join(dir, "goose"), "#!/bin/sh\n");
      await chmod(join(dir, "goose"), 0o755);
      await writeFile(join(dir, "gemini"), "not a program");
      assert.equal(onPath("goose", ["/no/such/dir", dir].join(delimiter)), true);
      assert.equal(onPath("gemini", dir), false, "not executable");
      assert.equal(onPath("opencode", dir), false, "not there");
      assert.equal(onPath("goose", undefined), false);
      assert.equal(onPath("goose", ""), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
