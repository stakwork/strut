import type { AcpClient } from "./_client.js";

/**
 * The models an ACP agent offers for a session, and the one it is on, as its
 * session/new or session/load answer says. Two shapes, checked 2026-12-08
 * against the pinned adapters:
 * - `configOptions`, a `select` whose `category` is "model" (ACP's session
 *   config options), set with session/set_config_option, whose answer is the
 *   options after. Claude Code's adapter has only this one (it refuses
 *   session/set_model) and lists its own `default` among the models, its
 *   description naming the model it stands for ("Opus 5.5"). Codex's has it
 *   too.
 * - the older `models` (`availableModels`, `currentModelId`), set with
 *   session/set_model. Codex's adapter sends it beside the option.
 * The option wins when an agent sends both.
 */
export interface AgentModels {
  /** The id of the model option (session/set_config_option), or null for
   *  the older `models` (session/set_model). */
  option: string | null;
  /** The model the session is on. */
  current?: string;
  models: AgentModel[];
}

export interface AgentModel {
  id: string;
  name: string;
  description?: string;
}

/** What an answer (session/new, session/load, session/set_config_option, a
 *  `config_option_update`) says of the agent's models; undefined when it
 *  says nothing. */
export function readModels(res: unknown): AgentModels | undefined {
  const r = res as { configOptions?: unknown; models?: unknown } | undefined;
  const option = Array.isArray(r?.configOptions)
    ? (r.configOptions as Array<Record<string, any>>).find((o) => o?.category === "model" && o.type === "select" && typeof o.id === "string")
    : undefined;
  if (option) {
    return { option: option["id"], ...(typeof option["currentValue"] === "string" ? { current: option["currentValue"] } : {}), models: selectOptions(option["options"]) };
  }
  const legacy = r?.models as { availableModels?: unknown; currentModelId?: unknown } | undefined;
  if (legacy && Array.isArray(legacy.availableModels)) {
    const models = (legacy.availableModels as Array<Record<string, unknown>>)
      .filter((m) => typeof m?.["modelId"] === "string")
      .map((m) => model(m["modelId"] as string, m["name"], m["description"]));
    return { option: null, ...(typeof legacy.currentModelId === "string" ? { current: legacy.currentModelId } : {}), models };
  }
  return undefined;
}

/** A select's options, its groups (`{ group, options }`) flattened. */
function selectOptions(options: unknown): AgentModel[] {
  if (!Array.isArray(options)) return [];
  return (options as Array<Record<string, unknown>>).flatMap((o) =>
    Array.isArray(o?.["options"]) ? selectOptions(o["options"]) : typeof o?.["value"] === "string" ? [model(o["value"] as string, o["name"], o["description"])] : [],
  );
}

function model(id: string, name: unknown, description: unknown): AgentModel {
  return { id, name: typeof name === "string" && name ? name : id, ...(typeof description === "string" && description ? { description } : {}) };
}

/** Put the session on `id` when the agent offers it, and answer the models
 *  after. A model it doesn't offer, or a set it refuses, leaves them as
 *  they are. */
export async function pickModel(client: AcpClient, sessionId: string, state: AgentModels, id: string): Promise<AgentModels> {
  if (state.current === id || !state.models.some((m) => m.id === id)) return state;
  try {
    if (state.option !== null) {
      const res = await client.request("session/set_config_option", { sessionId, configId: state.option, value: id });
      return readModels(res) ?? { ...state, current: id };
    }
    await client.request("session/set_model", { sessionId, modelId: id });
    return { ...state, current: id };
  } catch {
    return state;
  }
}

/** What a person reads for the model the session is on: its name, and for
 *  an agent's own `default` the model its description names (Claude Code's
 *  "Default (recommended)" is "Opus 5.5"). Undefined when the agent names
 *  none. */
export function currentModel(state: AgentModels | undefined): { id: string; name: string } | undefined {
  if (!state?.current) return undefined;
  const m = state.models.find((x) => x.id === state.current);
  return { id: state.current, name: m ? (m.id === "default" && m.description ? m.description : m.name) : state.current };
}

/** The models a person picks from: all but an agent's own `default` (Claude
 *  Code's recommended one). A person's Default is a turn that names no
 *  model, which runs on whatever the agent is set to. */
export function pickable(state: AgentModels | undefined): Array<{ id: string; name: string }> {
  return (state?.models ?? []).filter((m) => m.id !== "default").map(({ id, name }) => ({ id, name }));
}
