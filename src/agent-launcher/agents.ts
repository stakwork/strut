/**
 * The ACP agents a sandbox runs (plans/agent-containers.md §2.5, Decided 7):
 * each one's npm package, pinned, and the command that speaks ACP on stdio.
 * The one list: `acp/prompt` runs the adapters through `npx` at these
 * versions in `local` mode, and from the agent programs volume in container
 * mode, which the launcher fills from this list (`agentsManifest`). Pure: no
 * Docker, no disk. docs/agent-launcher.md "The agent programs".
 */

import { createHash } from "node:crypto";

/** Where the agent programs volume is mounted in a sandbox, read-only. */
export const AGENTS = "/opt/agents";

export interface AgentPin {
  /** The npm package and its exact version. */
  package: string;
  version: string;
  /** Its program (in `node_modules/.bin`) and the arguments that start ACP. */
  bin: string;
  args: readonly string[];
  /** Its install script must run. npm skips every package's that is not
   *  approved (`allowScripts`), and only these are. */
  installScript?: true;
}

/** Checked 2026-12-25 (claude 0.119.2): each starts in strut's image as the sandbox's user
 *  and answers ACP's `initialize`, with an HTTP MCP server among what it
 *  takes. goose and Antigravity are not on npm, so no sandbox has them. */
export const AGENT_PINS = {
  claude: { package: "@agentclientprotocol/claude-agent-acp", version: "0.119.2", bin: "claude-agent-acp", args: [] },
  codex: { package: "@agentclientprotocol/codex-acp", version: "2.2.2", bin: "codex-acp", args: [] },
  gemini: { package: "@google/gemini-cli", version: "0.72.0", bin: "gemini", args: ["--acp"] },
  // Its install script puts the program for the platform in place: without
  // it, linux-x64 has a 479-byte stand-in.
  opencode: { package: "opencode-ai", version: "1.19.6", bin: "opencode", args: ["acp"], installScript: true },
} as const satisfies Record<string, AgentPin>;

export type PinnedAgent = keyof typeof AGENT_PINS;

/** What goes in the volume: the `package.json` the fill installs from. */
export interface AgentsManifest {
  private: true;
  dependencies: Record<string, string>;
  allowScripts: Record<string, true>;
}

export function agentsManifest(pins: Record<string, AgentPin> = AGENT_PINS): AgentsManifest {
  const all = Object.values(pins);
  return {
    private: true,
    dependencies: Object.fromEntries(all.map((p) => [p.package, p.version])),
    // Pinned to the version, so a bump is approved again by hand here.
    allowScripts: Object.fromEntries(all.filter((p) => p.installScript).map((p) => [`${p.package}@${p.version}`, true as const])),
  };
}

export const AGENTS_MANIFEST = agentsManifest();

/** A set of pins: 12 hex of its manifest. Each set is a volume of its own
 *  (`<prefix>-<set>`), so a bump never changes what a running sandbox sees. */
export function agentsSet(m: AgentsManifest): string {
  return createHash("sha256").update(JSON.stringify(m)).digest("hex").slice(0, 12);
}

/** The command that starts a pinned agent in a sandbox. */
export function sandboxCommand(pin: AgentPin): string[] {
  return [`${AGENTS}/node_modules/.bin/${pin.bin}`, ...pin.args];
}
