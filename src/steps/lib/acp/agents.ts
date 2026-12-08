import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { bootEnv } from "../../../env.js";
import { AGENT_PINS } from "../../../agent-launcher/agents.js";
import { ACP_PRESETS, AGENT_TITLES } from "./prompt.js";
import { onPath } from "./_path.js";

export { onPath };

/**
 * The coding agents a turn can run on here (plans/agent-containers.md §9.1):
 * each preset `acp/prompt` and the `agent` step take as `agent`, and whether
 * it can run for a person on this server:
 *  - on one person's own machine (`services.localAgents`,
 *    `STRUT_LOCAL_AGENTS=1`): its program on strut's PATH (`npx` for the
 *    ones strut starts through npx), on the person's own login;
 *  - in container mode: the pinned ones, from the agent programs volume,
 *    when this strut can give the turn a gateway grant (`services.llm`);
 *  - anywhere else (a shared server in local mode): none, since it would run
 *    in strut's own container.
 * Whether the person is signed in to it is the agent's own to say, on its
 * first turn: acp/prompt fails `sign_in:` with the command that signs them
 * in. What strut's own assistant app offers beside the models
 * (`llm/models`).
 */
export default defineStep({
  type: "acp/agents",
  effect: "read",
  description:
    "The coding agents a turn can run on here, as the `agent` an agent step or a conversation's launch (`input.agent`) takes: { agents: [{ name, title, available }] }. " +
    "`available`: it can run for a person here: on one person's own machine (STRUT_LOCAL_AGENTS) its program, or npx, on strut's PATH; in container mode the pinned ones, when the server can grant a turn the gateway; on a shared server in local mode, none. Being signed in to it is not checked here: a turn on an agent the person is not signed in to fails `sign_in:`, with the command that signs them in.",
  input: z.object({}),
  output: z.object({ agents: z.array(z.object({ name: z.string(), title: z.string(), available: z.boolean() })) }),
  async run(_cfg, ctx?: StepContext) {
    const services = ctx?.services as { sandboxFor?: unknown; llm?: unknown; localAgents?: boolean } | undefined;
    const sandboxed = services?.sandboxFor !== undefined;
    const path = bootEnv()["PATH"];
    const runs = (name: string, cmd: string): boolean =>
      sandboxed ? services?.llm !== undefined && name in AGENT_PINS : services?.localAgents === true && onPath(cmd, path);
    return {
      agents: Object.entries(ACP_PRESETS).map(([name, [cmd]]) => ({ name, title: AGENT_TITLES[name] ?? name, available: runs(name, cmd!) })),
    };
  },
});
