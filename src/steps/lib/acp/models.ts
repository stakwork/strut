import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { bootEnv } from "../../../env.js";
import { startLocal, type StartProgram } from "../../../shell.js";
import { AcpClient } from "./_client.js";
import { pickable, readModels } from "./_models.js";
import { onPath } from "./_path.js";
import { ACP_PRESETS } from "./prompt.js";

/**
 * The models a coding agent offers its person, for a picker: what
 * acp/prompt's `model` takes. Read from the agent itself, since they are
 * its login's (Claude Code on a subscription lists what that plan has): the
 * agent is started once, asked for a session (session/new, in a folder of
 * strut's own, no prompt), and stopped. That takes a second or more, so the
 * answer is kept per agent for an hour; a read that fails (not signed in,
 * no answer in 30 s) is not kept, so the next one asks again.
 *
 * Only a preset, never a command line: an app's page asks, and it never
 * names what strut starts. Only where acp/agents says the agent runs on
 * this machine (`services.localAgents`, its program on strut's PATH); in
 * container mode an agent starts in a run's sandbox on a gateway grant,
 * which a read has neither of, and the list is empty there.
 */

const KEEP_MS = 60 * 60 * 1000;
const READ_MS = 30_000;

type Models = Array<{ id: string; name: string }>;

/** Per agent: the read in flight or done, and when it started. */
const kept = new Map<string, { at: number; models: Promise<Models> }>();

/**
 * Start the agent `line` in `cwd`, read its models off a new session, and
 * stop it. Throws when it won't start, refuses the session (not signed in)
 * or does not answer in `timeoutMs`.
 */
export async function readAgentModels(line: string[], opts: { cwd: string; start?: StartProgram; timeoutMs?: number }): Promise<Models> {
  const [cmd, ...args] = line;
  if (!cmd) throw new Error("acp/models: no command");
  const agent = (opts.start ?? startLocal)({ cmd, args, cwd: opts.cwd, stdin: true });
  const client = new AcpClient(agent, cmd, {
    update: () => {},
    permission: () => ({ outcome: "cancelled" }),
  });
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`acp/models: ${cmd} did not answer in ${Math.round((opts.timeoutMs ?? READ_MS) / 1000)} s`)), opts.timeoutMs ?? READ_MS);
  });
  try {
    return await Promise.race([
      (async () => {
        await client.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: "strut", version: "1" } });
        return pickable(readModels(await client.request("session/new", { cwd: opts.cwd, mcpServers: [] })));
      })(),
      late,
    ]);
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

export default defineStep({
  type: "acp/models",
  effect: "read",
  description:
    "The models a coding agent offers its person, as acp/prompt's (and the agent step's) `model` takes them: { models: [{ id, name }] }. `agent`: a preset (claude, codex, …), as acp/agents lists them. " +
    "Read from the agent itself, on its own login: started once, asked for a session, stopped (a second or more), and kept for an hour. Empty when the agent does not run on this machine (acp/agents), names no models, or could not be read (not signed in). The agent's own default is not listed: a turn that names no model runs on it.",
  input: z.object({ agent: z.string().min(1).describe("a preset, as acp/agents names it") }),
  output: z.object({ models: z.array(z.object({ id: z.string(), name: z.string() })) }),
  async run(cfg, ctx?: StepContext) {
    const line = Object.hasOwn(ACP_PRESETS, cfg.agent) ? ACP_PRESETS[cfg.agent] : undefined;
    if (!line) throw new Error(`acp/models: no such agent "${cfg.agent}" — one of ${Object.keys(ACP_PRESETS).join(", ")}`);
    const services = ctx?.services as { sandboxFor?: unknown; localAgents?: boolean; dataDir?: string } | undefined;
    if (services?.sandboxFor !== undefined || services?.localAgents !== true || !onPath(line[0]!, bootEnv()["PATH"])) return { models: [] };
    const now = Date.now();
    const had = kept.get(cfg.agent);
    if (had && now - had.at < KEEP_MS) return { models: await had.models };
    const cwd = join(services.dataDir ?? join(tmpdir(), "strut"), "acp", "models");
    const models = mkdir(cwd, { recursive: true }).then(() => readAgentModels(line, { cwd, ...(ctx?.startProgram ? { start: ctx.startProgram } : {}) }));
    kept.set(cfg.agent, { at: now, models });
    try {
      return { models: await models };
    } catch (e) {
      if (kept.get(cfg.agent)?.models === models) kept.delete(cfg.agent);
      console.warn(`[acp/models] ${cfg.agent}: ${e instanceof Error ? e.message : String(e)}`);
      return { models: [] };
    }
  },
});
