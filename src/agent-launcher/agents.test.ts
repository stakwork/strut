import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AGENT_PINS, AGENTS_MANIFEST, agentsManifest, agentsSet, sandboxCommand } from "./agents.js";
import { ACP_PRESETS, parseAgent } from "../steps/lib/acp/prompt.js";

describe("the agent programs' pins (agent-launcher/agents.ts)", () => {
  it("installs every pinned agent at its exact version, and approves only the install script one needs, at that version", () => {
    assert.deepEqual(AGENTS_MANIFEST.dependencies, {
      "@agentclientprotocol/claude-agent-acp": AGENT_PINS.claude.version,
      "@agentclientprotocol/codex-acp": AGENT_PINS.codex.version,
      "@google/gemini-cli": AGENT_PINS.gemini.version,
      "opencode-ai": AGENT_PINS.opencode.version,
    });
    for (const v of Object.values(AGENTS_MANIFEST.dependencies)) assert.match(v, /^\d+\.\d+\.\d+$/, "exact, never a range");
    assert.deepEqual(AGENTS_MANIFEST.allowScripts, { [`opencode-ai@${AGENT_PINS.opencode.version}`]: true });
  });

  it("names a set by its manifest: a bump is another set", () => {
    assert.match(agentsSet(AGENTS_MANIFEST), /^[0-9a-f]{12}$/);
    assert.equal(agentsSet(agentsManifest()), agentsSet(AGENTS_MANIFEST));
    const bumped = agentsManifest({ ...AGENT_PINS, gemini: { ...AGENT_PINS.gemini, version: "9.9.9" } });
    assert.notEqual(agentsSet(bumped), agentsSet(AGENTS_MANIFEST));
  });

  it("starts a pinned agent from the volume in a sandbox, and through npx at the same pin on a person's own machine", () => {
    assert.deepEqual(sandboxCommand(AGENT_PINS.gemini), ["/opt/agents/node_modules/.bin/gemini", "--acp"]);
    assert.deepEqual(parseAgent("claude", true), ["/opt/agents/node_modules/.bin/claude-agent-acp"]);
    assert.deepEqual(parseAgent("opencode", true), ["/opt/agents/node_modules/.bin/opencode", "acp"]);
    assert.deepEqual(ACP_PRESETS["claude"], ["npx", "-y", `@agentclientprotocol/claude-agent-acp@${AGENT_PINS.claude.version}`]);
    assert.deepEqual(ACP_PRESETS["codex"], ["npx", "-y", `@agentclientprotocol/codex-acp@${AGENT_PINS.codex.version}`]);
    assert.deepEqual(parseAgent("gemini"), ["gemini", "--acp"], "the person's own install, on ACP's current flag");
    assert.throws(() => parseAgent("goose", true), /goose can't run in a sandbox: it has no npm package/);
    assert.deepEqual(parseAgent("node /job/agent.js --x", true), ["node", "/job/agent.js", "--x"], "a command line runs as it is");
  });
});
