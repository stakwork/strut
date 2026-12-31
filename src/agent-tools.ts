import { z } from "zod";
import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import type { SecretsCapability } from "./capabilities.js";
import { applyToolWrappers } from "./extensions.js";
import { accessedNodesOf, isFirstParty, mediaOf, messagesOf, stopOf, takeUsage, usageOf, type McpServer, type StepContext, type StepRegistry, withAccessedNodes, withMedia, withMessages, withUsage, workflowOf } from "./core.js";
import { ANSWERS_NOTE, GATE_NOTE, gatedSchema, proposalsOf, proposeCall } from "./proposals.js";
import { globToRegExp } from "./closure.js";
import { parseStepRef } from "./step-ref.js";
import { nameInsidePackage, stepInPackage } from "./package-lookup.js";
import { connectMcpTools } from "./mcp-servers.js";
import { withinReach } from "./reach.js";
import { outputTooBig } from "./output-cap.js";
import { guardEscapes } from "./escaped-errors.js";
import { liftedArtifacts } from "./artifact-refs.js";
import { capToolOutput } from "./chat-store.js";
import { gatedByDefault, grantsTool, mcpGrantName, MCP_GRANT_PREFIX, resolveRegistration, type McpRegistry } from "./mcp-registry.js";
import { isSystemWorkflow, SYSTEM_WRITER } from "./system-workflows.js";
import { maskSecretValues } from "./shell.js";
import { resolveStep } from "./steps/registry.js";

/**
 * strut's tools for an agent: what the `agent` step (src/steps/core/agent.ts)
 * and `acp/prompt` (src/steps/lib/acp/prompt.ts) both hand their agent, built
 * one way so the two cannot drift apart (plans/agent-containers.md §8).
 *
 * - `grantTools`: the registry steps a step grants (`agentTools`), each a
 *   step run with the agent's context, those in `approve` recording a
 *   proposal instead; then, once connected, the caller's MCP servers
 *   (`ctx.mcp`) and the registered ones granted (`mcp/<server>/…`).
 * - `wrapToolsWithMask` and `wrapToolsWithEmit`: every result masked of
 *   the step's secrets, and a run event per call.
 * - `schemaAnswerTool`: the reply shape as the `final_answer` tool.
 *
 * The `agent` step adds its own built-ins (bash, the editor, the web tools)
 * around these; an ACP agent brings its own and gets these over MCP for the
 * turn (src/turn-doors.ts).
 */

// ── Registry steps as tools (agentTools) ──────────────────────────────────────

/** Tool-call name from a registry step type: tool names can't contain slashes
 *  (`browser/click` → `browser_click`), so we sanitize for the LLM and map back. */
export function toolNameFor(stepType: string): string {
  return stepType.replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * Expand `agentTools` entries against the registry: a name containing `*` is a
 * glob over registry step types (e.g. `"jarvis/*"` → every jarvis step), so a
 * whole namespace can be granted in one entry and new steps in it are picked
 * up automatically. Plain names pass through untouched (unknown ones still
 * warn in the tool-build loop). Duplicates collapse (first occurrence wins);
 * glob matches are sorted for a stable tool order.
 *
 * In a package (`pkg`, the frame's — src/package-lookup.ts) a name is the
 * package's own step first, and a glob matches the package's steps and the
 * strut's, the package's copy winning per name: `graph/*` from a package
 * that ships one `graph/` step of its own still finds the lib's others.
 */
export function expandAgentTools(names: string[], registry: StepRegistry, pkg?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const has = (t: string) => !!registry[t];
  for (const name of names) {
    let matches: string[];
    if (name.includes("*")) {
      const re = globToRegExp(name);
      const types = Object.keys(registry);
      const strut = types.filter((t) => re.test(t)).map((t) => stepInPackage(pkg, t, has));
      const own = pkg ? types.filter((t) => t.startsWith(`${pkg}/`) && re.test(t.slice(pkg.length + 1))) : [];
      matches = [...new Set([...own, ...strut])].sort();
      if (matches.length === 0) {
        console.warn(`[agent] agentTools: pattern "${name}" matched no step types`);
      }
    } else {
      matches = [stepInPackage(pkg, name, has)];
    }
    for (const m of matches) {
      if (!seen.has(m)) {
        seen.add(m);
        out.push(m);
      }
    }
  }
  return out;
}

/** Truncate a tool's I/O for the run-event log (the full thing lives in the
 *  model transcript; the event log only needs a readable preview). */
export function summarizeForEvent(v: unknown): string {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  return s.length > 1500 ? s.slice(0, 1500) + "\n[… truncated for event log …]" : s;
}

/**
 * Turn a list of registry step-types into AI-SDK tools the agent can call — the
 * "tools ARE steps" model. Each step's `input` Zod schema becomes the tool's
 * input schema and its `run` is the executor (validated against that schema).
 *
 * Does NOT emit run events itself — `wrapToolsWithEmit` does that uniformly for
 * built-ins AND registry tools, so there's a single shared call counter and one
 * code path. Pure + offline-testable (inject the `tool` factory + a fake
 * registry; no model/network). Unknown step-types are skipped. Returns a record
 * keyed by the sanitized tool name.
 *
 * Each tool's `toModelOutput` is `registryToolModelOutput`: a step that marks
 * its output with `withMedia` shows the model the media beside the JSON.
 */
/** `ctx.park` for an agent's tool call: the call fails, which the model
 *  reads (src/park.ts) — an agent cannot wait in the middle of a turn. */
const refuseParkInTool = (on: string): never => {
  throw new Error(`park_refused: this step waits (${on}); an agent cannot wait in the middle of a turn — run it as a step of the workflow`);
};
const parkRefusalInTool = (): string => "an agent cannot wait in the middle of a turn — run this step as a step of the workflow";

export function buildRegistryTools(
  names: string[] | undefined,
  registry: StepRegistry | undefined,
  ctx: StepContext | undefined,
  // The AI SDK `tool()` factory. Typed loosely (like the built-in tools, which
  // cast `inputSchema` to any) — the SDK's Tool generics over-constrain here.
  toolFactory: (def: any) => unknown,
  // The gate (plans/proposals.md §1): a type in `approve` is built with the
  // same name and schema (plus `rationale`), but a call records a proposal
  // instead of running the step — `proposeCall`.
  gate?: { approve: ReadonlySet<string>; session?: string },
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!names?.length || !registry) return out;
  // A Ladybug workspace graph adds each step's `graphNotes.ladybug`; a Neo4j one sees the description alone.
  const ladybug = (ctx?.services as { graph?: { kind?: unknown } } | undefined)?.graph?.kind === "ladybug";
  for (const stepType of expandAgentTools(names, registry, ctx?.package)) {
    const def = registry[stepType];
    if (!def) {
      // A system workflow's tools are its guard rails (tidy-memory without
      // graph/duplicates merges blind): an older strut refuses to run it.
      if (writerOf(ctx) === SYSTEM_WRITER) throw new Error(`agent: agentTools: unknown step type "${stepType}"`);
      console.warn(`[agent] agentTools: unknown step type "${stepType}" — skipping`);
      continue;
    }
    // Who wrote it is the workflow's to say, never the model's: a step that
    // records `created_by` (graph/merge, graph/unmerge) loses the field
    // from its tool schema and is stamped with the run's workflow instead —
    // "janitor" for a system workflow (src/system-workflows.ts).
    const stamp = def.input instanceof z.ZodObject && "created_by" in def.input.shape ? writerOf(ctx) : undefined;
    const gated = !!gate?.approve.has(stepType);
    // What only a Ladybug graph has stays out of another backend's tools: the step, or its fields.
    if (!ladybug && def.graphNotes?.ladybugOnly) continue;
    const hidden = [...(stamp ? ["created_by"] : []), ...(!ladybug ? (def.graphNotes?.ladybugInputs ?? []) : [])];
    const own = def.input instanceof z.ZodObject ? hidden.filter((k) => k in (def.input as z.ZodObject).shape) : [];
    const schema = own.length ? (def.input as z.ZodObject).omit(Object.fromEntries(own.map((k) => [k, true])) as Record<string, true> & Record<number, never>) : def.input;
    // A package's own step is shown by its name inside the package, as the
    // strut that published it showed it (src/package-lookup.ts).
    out[toolNameFor(nameInsidePackage(ctx?.package, stepType))] = toolFactory({
      description:
        ((ladybug && def.graphNotes?.ladybugDescription) || def.description || `Run the "${stepType}" step.`) +
        (ladybug && def.graphNotes?.ladybug ? ` ${def.graphNotes.ladybug}` : "") +
        (gated ? GATE_NOTE + (def.answerGated ? ANSWERS_NOTE : "") : ""),
      inputSchema: gated ? gatedSchema(schema) : schema,
      execute: async (input: unknown, options?: { strutToolPath?: string }) => {
        let rationale: string | undefined;
        if (gated && input && typeof input === "object" && "rationale" in input) {
          const { rationale: r, ...rest } = input as { rationale?: unknown };
          rationale = typeof r === "string" && r.trim() ? r.trim() : undefined;
          input = rest;
        }
        let parsed: unknown;
        try {
          parsed = def.input.parse(stamp ? { ...(input as object), created_by: stamp } : (input ?? {}));
        } catch (e) {
          return `Error: invalid input for "${stepType}": ${(e as Error).message}`;
        }
        // Run the step with the agent's ctx (leaf tool-steps reach
        // ctx.services etc.). The nesting/emit is added by wrapToolsWithEmit,
        // which also threads this call's event path in via `strutToolPath` —
        // adopting it as the child ctx path makes any events the step itself
        // emits (e.g. a nested `agent` step's own tool calls) nest UNDER this
        // call's span instead of appearing as flat siblings of it.
        // A sub-agent the model configures is held to this agent (holdSubAgent).
        if (stepType === "agent") {
          const held = holdSubAgent(parsed, names, gate?.approve, registry, ctx?.package);
          if (typeof held === "string") return `Error: ${held}`;
          parsed = held;
        }
        const base: StepContext = ctx ??
          ({ runId: "", path: "", scope: {}, input: undefined, emit: (async () => {}) as any, services: undefined });
        // A tool-step cannot PARK (src/park.ts): a turn cannot be resumed
        // mid-loop, so a step that would wait fails this call instead.
        const childCtx: StepContext = {
          ...base,
          agentTool: true,
          ...(options?.strutToolPath ? { path: options.strutToolPath } : {}),
          park: refuseParkInTool,
          parkRefusal: parkRefusalInTool,
        };
        if (gated) {
          // A call the step answers itself has nothing for a person to decide here.
          const own = def.answerGated ? await guardEscapes(`tool "${childCtx.path || stepType}"`, () => def.answerGated!(parsed, childCtx)) : undefined;
          if (own !== undefined) return own;
          return proposeCall(stepType, def, parsed, rationale, childCtx, { session: gate?.session });
        }
        // An error the tool-step lets escape fails this call, which the model
        // reads, rather than the whole agent (src/escaped-errors.ts).
        const checked = withinReach(stepType, parsed, childCtx);
        return guardEscapes(`tool "${childCtx.path || stepType}"`, () => def.run(parsed, checked));
      },
      toModelOutput: ({ output }: { output: unknown }) => registryToolModelOutput(output),
    });
  }
  return out;
}

/**
 * A sub-agent's config as the model wrote it (`agent` granted as a tool),
 * held to its parent: its `agentTools` within the parent's grants, and each
 * step the parent asks before running (`approve`) that the sub-agent holds
 * added to its own `approve`. Else the model could hand a sub-agent any
 * step — a sealed one, a gated one — to run without asking. A string is the
 * refusal the model reads.
 */
export function holdSubAgent(
  cfg: unknown,
  parentGrants: string[],
  parentApprove: ReadonlySet<string> | undefined,
  registry: StepRegistry,
  pkg?: string,
): Record<string, unknown> | string {
  const c = (cfg ?? {}) as { agentTools?: string[]; approve?: string[] };
  const granted = new Set(expandAgentTools(parentGrants, registry, pkg));
  const held = expandAgentTools(c.agentTools ?? [], registry, pkg);
  const extra = held.find((t) => !granted.has(t));
  if (extra) return `a sub-agent may hold only the tools you hold: "${extra}" is not one of them`;
  const gates = [...(parentApprove ?? [])].filter((t) => held.includes(t));
  if (!gates.length) return cfg as Record<string, unknown>;
  return { ...(cfg as Record<string, unknown>), approve: [...new Set([...(c.approve ?? []), ...gates])] };
}

/** `ctx` without the caller's MCP servers — what an agent with `mcp: false`
 *  hands its tools. */
function withoutMcp(ctx: StepContext): StepContext {
  const { mcp: _mcp, ...rest } = ctx;
  return rest;
}

/** The `created_by` an agent tool's write is stamped with: the run's
 *  top-level workflow, or "janitor" for one strut ships. "agent" outside a
 *  workflow. */
export function writerOf(ctx: StepContext | undefined): string {
  const workflow = ctx ? workflowOf(ctx) : "";
  if (!workflow) return "agent";
  return isSystemWorkflow(workflow) ? SYSTEM_WRITER : workflow;
}

/**
 * What the model sees of a registry tool's result. An unmarked output gets
 * the AI SDK's own default — a string as text, anything else as JSON — so
 * nothing changes for existing tools. An output marked with `withMedia`
 * becomes a content result: the same JSON as a text part, then one file part
 * per media entry (bytes sent as base64), which is how a `browser/screenshot`
 * step shows the model the frame it took. The `execute` result itself stays
 * the plain marked object, so the event log, templates and `maskDeep` see
 * only the JSON; the recorded session (`step.end.messages`) keeps what the
 * model saw, file parts included.
 */
export function registryToolModelOutput(output: unknown): ToolResultOutput {
  const media = mediaOf(output);
  if (!media) {
    return typeof output === "string" ? { type: "text", value: output } : { type: "json", value: toJsonValue(output) };
  }
  return {
    type: "content",
    value: [
      { type: "text", text: JSON.stringify(output) },
      ...media.map((m) => ({
        type: "file" as const,
        data: { type: "data" as const, data: typeof m.data === "string" ? m.data : Buffer.from(m.data).toString("base64") },
        mediaType: m.mediaType,
        ...(m.filename ? { filename: m.filename } : {}),
      })),
    ],
  };
}

/** The SDK's own coercion of a tool result to JSON (`undefined` → null). */
function toJsonValue(value: unknown): Extract<ToolResultOutput, { type: "json" }>["value"] {
  if (value === undefined) return null;
  const s = JSON.stringify(value);
  return s === undefined ? null : JSON.parse(s);
}

/** Recursively mask secret values in every string leaf of a tool result.
 *  Tool outputs are JSON-ish (they get persisted to run events), so a plain
 *  object/array/primitive walk covers them. */
export function maskDeep(value: unknown, values: string[]): unknown {
  if (!values.length) return value;
  if (typeof value === "string") return maskSecretValues(value, values);
  // Rebuilding a container drops its non-enumerable markers — carry them over.
  if (Array.isArray(value)) return carryMarkers(value.map((x) => maskDeep(x, values)), value, values);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskDeep(v, values);
    return carryMarkers(out, value, values);
  }
  return value;
}

/** Re-attach the markers a rebuilt container lost: node refs, media and
 *  spend as they are (ids, image bytes and counts, not secrets); a session
 *  masked like everything else — a tool result echoing `$KEY` sits inside
 *  it too. */
function carryMarkers<T>(rebuilt: T, original: unknown, values: string[]): T {
  const session = messagesOf(original);
  return withUsage(
    withMedia(
      withMessages(
        withAccessedNodes(rebuilt, accessedNodesOf(original) ?? []),
        session ? (maskDeep(session, values) as unknown[]) : undefined,
      ),
      mediaOf(original),
    ),
    usageOf(original),
  );
}

// ── Every call masked, and a run event per call ──────────────────────────────

/**
 * Wrap every tool's `execute` so its RESULT is masked before the model (and
 * the event log — this runs inside `wrapToolsWithEmit`'s wrapping) sees it.
 * The complement to `secretsEnv`: values reach the bash SUBPROCESS, and this
 * guarantees they never travel back into the model's context via any tool
 * output — `echo $KEY`, `env`, a curl error echoing the URL, or a file the
 * shell wrote and the editor tool later views. Mutates `tools` in place.
 *
 * What it cannot do: stop the shell itself from SENDING `$KEY` somewhere
 * (egress under prompt injection). That residual is accepted and documented
 * (EVOLVE_SPEC §4.4) — grant secretsEnv only to narrow research agents.
 */
export function wrapToolsWithMask(tools: Record<string, any>, secretValues: string[]): void {
  if (!secretValues.length) return;
  for (const t of Object.values(tools)) {
    const orig = t?.execute;
    if (typeof orig !== "function") continue;
    t.execute = async (input: unknown, opts: unknown) =>
      maskDeep(await (orig as (i: unknown, o: unknown) => Promise<unknown>)(input, opts), secretValues);
  }
}

/**
 * Wrap EVERY tool's `execute` (built-ins + agentTools) so each call emits a
 * nested `step.start`/`step.end` (or `step.error`) run event at
 * `<agentPath>/NNN-<tool>` with `stepType: "tool:<name>"`. A single shared
 * counter (`NNN`) gives the calls a globally-ordered, sortable path — that's
 * what makes the otherwise-opaque agent loop visible in the events panel / run
 * drill-down. Mutates `tools` in place.
 *
 * No-op when there's no runner ctx (in-code/test) or no path. Skips
 * `final_answer` (terminal, noisy) and any tool with no function `execute`
 * (provider-executed tools like anthropic `web_search`). Output is truncated in
 * the event only (the model still sees the full result) — except the
 * provenance marker: a result marked with `withAccessedNodes` gets its node
 * refs lifted verbatim onto the `step.end` event as `nodes`, the one part of
 * tool output that must survive into the log untruncated because it is data
 * for the graph projector (`ACCESSED` edges), not a preview for humans. A
 * result that declares `artifacts` gets them lifted the same way
 * (`liftedArtifacts`), so a page sees a work product appear mid-turn.
 */
/** A tool loop's calls: the count that numbers their event paths, and the
 *  ones still running. A cancel ends the AI SDK's stream at once (since ai
 *  7.0.130 it rejects on abort without waiting for a tool), so the step waits
 *  for those (`settleTools`) before it ends: the cancelled command's report
 *  is on the record, and nothing is emitted after the step's own end. */
export interface ToolCalls {
  n: number;
  running?: Set<Promise<unknown>>;
}

/** Waits for the calls still running, at most `ms`: a tool that ignores the
 *  abort never holds a cancel up for long. */
export async function settleTools(calls: ToolCalls, ms = 5_000): Promise<void> {
  if (!calls.running?.size) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((r) => {
    timer = setTimeout(r, ms);
    timer.unref?.();
  });
  await Promise.race([Promise.allSettled([...calls.running]), late]);
  clearTimeout(timer);
}

export function wrapToolsWithEmit(tools: Record<string, any>, ctx: StepContext | undefined, counter: ToolCalls = { n: 0 }): void {
  applyToolWrappers(tools, ctx);
  if (!ctx?.emit || !ctx.path) return;
  const basePath = ctx.path;
  const emit = ctx.emit as unknown as (e: Record<string, unknown>) => Promise<void>;
  for (const [name, t] of Object.entries(tools)) {
    if (name === "final_answer") continue;
    const orig = t?.execute;
    if (typeof orig !== "function") continue;
    const emitted = async (input: unknown, opts: unknown) => {
      const n = ++counter.n;
      const path = `${basePath}/${String(n).padStart(3, "0")}-${name}`;
      const startedAt = Date.now();
      // The AI SDK's own id for this call (`opts.toolCallId`) — what joins
      // these events to the same call's `tool-result` part in the recorded
      // transcript (`step.end.messages`), which holds the full result.
      const toolCallId = (opts as { toolCallId?: unknown } | undefined)?.toolCallId;
      const idField = typeof toolCallId === "string" ? { toolCallId } : {};
      await emit({ type: "step.start", path, stepType: `tool:${name}`, input, ...idField });
      try {
        // Thread this call's event path to the tool (registry tools adopt it
        // as their child ctx path, so nested emits land under this span).
        const optsWithPath =
          typeof opts === "object" && opts !== null
            ? { ...(opts as Record<string, unknown>), strutToolPath: path }
            : { strutToolPath: path };
        const out = await (orig as (i: unknown, o: unknown) => Promise<unknown>)(input, optsWithPath);
        // The event keeps a preview, but the whole result goes on the
        // model's context and into the transcript the session and the run
        // log keep: a result past the cap fails the call (src/output-cap.ts),
        // and the SDK hands the model the error text as the tool's result.
        const tooBig = outputTooBig(out, `the ${name} tool's result`);
        if (tooBig) throw tooBig;
        const nodes = accessedNodesOf(out);
        const messages = messagesOf(out); // a sub-agent's session
        // Work products the tool declared (plans/work-products.md §3): data
        // for a page following the run, which reads only the preview below.
        const artifacts = liftedArtifacts(out);
        await emit({
          type: "step.end",
          path,
          stepType: `tool:${name}`,
          output: summarizeForEvent(out),
          durationMs: Date.now() - startedAt,
          ...idField,
          ...(nodes ? { nodes } : {}),
          ...(messages ? { messages } : {}),
          ...(artifacts ? { artifacts } : {}),
          // A sub-agent's spend (or a waited-on run's): the output above is
          // a string cut at 1500 chars, so it rides as fields of its own.
          ...takeUsage(out),
        });
        return out;
      } catch (e) {
        await emit({ type: "step.error", path, stepType: `tool:${name}`, error: { message: (e as Error).message }, ...idField });
        throw e;
      }
    };
    t.execute = (input: unknown, opts: unknown) => {
      const call = emitted(input, opts);
      const running = (counter.running ??= new Set());
      running.add(call);
      const done = () => void running.delete(call);
      call.then(done, done);
      return call;
    };
  }
}

// ── What a step grants its agent ─────────────────────────────────────────────

/** What a step grants its agent beyond the agent's own tools: its
 *  `agentTools`, `approve` and `mcp` inputs, and the thread a proposal names. */
export interface Grants {
  /** Registry step types (globs too), and `mcp/<server>/<tool>` for a
   *  registered MCP server's tools. */
  agentTools: string[];
  /** Those among them the person decides first: a call records a proposal. */
  approve: string[];
  /** The caller's MCP servers (`ctx.mcp`) too, for the agent and for what
   *  it launches through its tools. */
  mcp: boolean;
  session?: string;
}

export interface GrantedTools {
  /** The registry steps granted, by tool name in grant order, capped: not
   *  yet masked or emitting (the caller wraps them with its own). */
  tools: Record<string, any>;
  /** The context every tool call runs on. */
  toolCtx: StepContext | undefined;
  /** The MCP servers' tools, after the names in `taken`: the caller's, then
   *  the registered ones granted, each masked and emitting a run event per
   *  call. `close` ends their clients. */
  connect(o: { taken: string[]; secretValues: string[]; calls: ToolCalls }): Promise<{ tools: Record<string, any>; close: () => Promise<void> }>;
}

/**
 * The tools a step grants its agent, built as the `agent` step always has:
 * registry steps run with the agent's context, those in `approve` recording
 * a proposal instead of running, then the MCP servers once `connect`ed.
 * `maxChars` caps what the model reads of a step's result (read at each
 * call); `onStop` hears the first tool whose output is marked `withStop`.
 * `step` names the caller in an error.
 */
export async function grantTools(
  cfg: Grants,
  ctx: StepContext | undefined,
  o: { maxChars: () => number; onStop?: (tool: string) => void; step?: string },
): Promise<GrantedTools> {
  const { tool, jsonSchema } = await import("ai");
  const step = o.step ?? "agent";
  // Registry-backed tools (the "tools are steps" model). Merged ON TOP of the
  // (filtered) built-ins — explicitly requested, so not subject to toolFilter.
  // Needs the runner-populated ctx.registry; absent (in-code/test) → no-op.
  // A pinned grant (`clip/shout@v1`) is loaded once here so the sync
  // lookup below finds it (src/step-ref.ts).
  if (ctx?.registry) {
    const reg = ctx.registry;
    for (const name of cfg.agentTools ?? []) if (parseStepRef(name).version) await resolveStep(reg, stepInPackage(ctx.package, name, (t) => !!reg[t]));
  }
  // `mcp: false`: the caller's servers stop here — a sub-agent, a job or a
  // child run this agent launches through its tools gets none. A copy of
  // its own: a session's earlier files join it once the thread is open.
  const toolCtx: StepContext | undefined = ctx && { ...(!cfg.mcp && ctx.mcp ? withoutMcp(ctx) : ctx) };
  // The agent whose turn it is says so itself (acp/prompt): a sub-agent's
  // tools are strut's own agent's, not an ACP turn's above it.
  if (toolCtx) {
    delete toolCtx.acpAgent;
    delete toolCtx.acpModel;
    delete toolCtx.turnModel;
    delete toolCtx.turnReasoning;
    delete toolCtx.onWorkflowPublished;
  }
  // The gate (plans/proposals.md §1): `approve` names the types the person
  // decides first. One among the grants is built as a tool that proposes;
  // one that is not still holds `meta/run-step` (`asks`, below), so leaving
  // a step out of the tools never lets it run around its ask.
  // `mcp/<server>/<tool>` entries name a registered MCP server's tools
  // (src/mcp-registry.ts), connected below; the rest are registry steps.
  const isMcp = (t: string) => t.startsWith(MCP_GRANT_PREFIX);
  const stepGrants = cfg.agentTools.filter((t) => !isMcp(t));
  const mcpGrants = cfg.agentTools.filter(isMcp);
  const mcpApprove = cfg.approve.filter(isMcp);
  const approve = new Set<string>();
  /** What `approve` names that is no tool of this agent: still the person's to decide. */
  const asked = new Set<string>();
  if (cfg.approve.some((t) => !isMcp(t)) && ctx?.registry) {
    const granted = new Set(expandAgentTools(stepGrants, ctx.registry, ctx.package));
    for (const t of expandAgentTools(cfg.approve.filter((t) => !isMcp(t)), ctx.registry, ctx.package)) {
      if (granted.has(t)) approve.add(t);
      else if (ctx.registry[t]) asked.add(t);
      else console.warn(`[${step}] approve: "${t}" is no step here — nothing to gate`);
    }
    if (approve.size && !proposalsOf(ctx.services) && !ctx.app) {
      throw new Error(`${step}: \`approve\` needs strut's proposals (ctx.services.proposals); the standard strut server provides them.`);
    }
  }
  // A run an APP launched holds no gated tool: nothing shows its proposals
  // to the person — the hosts draw the ones their own turns made — and a
  // page, code a model wrote, must not decide them. They are left out. A
  // FIRST-PARTY page's run keeps them (plans/jamie-app.md §3): strut's own
  // app shows the cards, and its viewer decides them (proposal/decide).
  const underApp = !!ctx?.app && !isFirstParty(ctx.app);
  const appGated = underApp && approve.size > 0;
  // Every tool call's context says what this agent asks before running,
  // with what its parent agent asks (a sub-agent runs on its parent's tool
  // context): `meta/run-step` refuses its gated tools' types (`gated`: call
  // the tool, which proposes) and PROPOSES the rest of `approve` (`asks`),
  // or a step would run through it with no card. Under an app, where no
  // card shows, both are refused.
  if (toolCtx && (approve.size || (underApp && asked.size))) toolCtx.gated = new Set([...(toolCtx.gated ?? []), ...approve, ...(underApp ? asked : [])]);
  if (toolCtx && asked.size && !underApp) toolCtx.asks = new Set([...(toolCtx.asks ?? []), ...asked]);
  const registryTools = buildRegistryTools(
    appGated ? expandAgentTools(stepGrants, ctx!.registry!, ctx!.package).filter((t) => !approve.has(t)) : stepGrants,
    ctx?.registry,
    toolCtx,
    tool,
    approve.size && !appGated ? { approve, session: cfg.session } : undefined,
  );
  // A tool-step whose output is marked `withStop` (core.ts) ends the turn
  // after this tool round (a device that has not answered, an approval
  // waiting on a person): the loop stops, and the one answer turn below
  // runs no tool. In code, not in the prompt, so a model cannot talk past
  // it; a marker, not a field, so the model never sees it and a step's own
  // `stop` field means nothing here.
  // What the model reads of a tool-step's result is capped where it is
  // made, at the cap `bash` gets (`capToolOutput`: each string, then the
  // whole result — a query's thousands of rows cut to their first and
  // last): one step can return megabytes, and a request with them in is
  // refused. The event log and `run.json` keep the step's own output.
  for (const [name, t] of Object.entries(registryTools) as [string, any][]) {
    const run = t.execute;
    t.execute = async (input: unknown, opts: unknown) => {
      const out = await run(input, opts);
      if (stopOf(out)) o.onStop?.(name);
      return out;
    };
    const own = t.toModelOutput;
    t.toModelOutput = async (out: unknown) => capToolOutput(await own(out), o.maxChars());
  }

  const connect: GrantedTools["connect"] = async ({ taken, secretValues, calls }) => {
    const tools: Record<string, any> = {};
    let closeMcp: (() => Promise<void>) | undefined;
    const close = async () => {
      await closeMcp?.();
    };
    try {
      // The caller's MCP servers (`ctx.mcp`, src/mcp-servers.ts): one client
      // each for this step, their tools after everything else and in name
      // order, masked of the credentials, a run event per call like any tool.
      // Not subject to toolFilter: the caller granted them.
      if (cfg.mcp && ctx?.mcp?.length) {
        const mcp = await connectMcpTools(ctx.mcp, {
          tool,
          jsonSchema,
          toModelOutput: registryToolModelOutput,
          taken,
          maxChars: o.maxChars,
        });
        closeMcp = mcp.close;
        wrapToolsWithMask(mcp.tools, [...secretValues, ...mcp.secretValues]);
        wrapToolsWithEmit(mcp.tools, ctx, calls);
        Object.assign(tools, mcp.tools);
      }
      // The registered servers it is granted (`agentTools: [mcp/linear/*]`),
      // their secrets read through the run's (the principal's own first).
      // A tool the server does not mark read-only, or one `approve:` names,
      // records a proposal instead of running (src/mcp-registry.ts).
      const mcpRegistry = (ctx?.services as { mcpRegistry?: McpRegistry } | undefined)?.mcpRegistry;
      if (mcpGrants.length && mcpRegistry && ctx) {
        const serverPatterns = mcpGrants.map((g) => globToRegExp(g.slice(MCP_GRANT_PREFIX.length).split("/")[0]!));
        const regs = (await mcpRegistry.list()).filter((r) => serverPatterns.some((re) => re.test(r.name)));
        const secrets = (ctx.services as { secrets?: SecretsCapability } | undefined)?.secrets;
        const servers: McpServer[] = [];
        for (const r of regs) {
          try {
            servers.push(await resolveRegistration(r, secrets));
          } catch (err) {
            console.warn(`[mcp] ${(err as Error).message} — its tools are skipped`);
          }
        }
        const byName = new Map(regs.map((r) => [r.name, r]));
        const registered = await connectMcpTools(servers, {
          tool,
          jsonSchema,
          toModelOutput: registryToolModelOutput,
          taken: [...taken, ...Object.keys(tools)],
          maxChars: o.maxChars,
          // Under an app, a tool that would be gated is left out (above).
          only: (server, t) => {
            if (!grantsTool(mcpGrants, server.name, t.name)) return false;
            const reg = byName.get(server.name);
            return !(ctx.app && reg && (grantsTool(mcpApprove, server.name, t.name) || gatedByDefault(reg, t)));
          },
          gate: (server, t) => {
            const reg = byName.get(server.name);
            if (!reg || !(grantsTool(mcpApprove, server.name, t.name) || gatedByDefault(reg, t))) return undefined;
            const type = mcpGrantName(server.name, t.name);
            // The card's title names the server and where it is, so a person sees what they allow.
            const def = { type, description: `${t.title ?? t.name} on ${server.name} (${new URL(server.url).origin}). ${t.description ?? ""}`, input: z.any(), output: z.any(), run: async () => undefined };
            return (input, rationale, options) => {
              const path = (options as { strutToolPath?: string } | undefined)?.strutToolPath;
              return proposeCall(type, def, input, rationale, { ...ctx, agentTool: true, ...(path ? { path } : {}) }, { session: cfg.session });
            };
          },
          gateNote: GATE_NOTE,
        });
        const closeLaunch = closeMcp;
        closeMcp = async () => {
          await closeLaunch?.();
          await registered.close();
        };
        wrapToolsWithMask(registered.tools, [...secretValues, ...registered.secretValues]);
        wrapToolsWithEmit(registered.tools, ctx, calls);
        Object.assign(tools, registered.tools);
      }
    } catch (err) {
      await close();
      throw err;
    }
    return { tools, close };
  };

  return { tools: registryTools, toolCtx, connect };
}

// ── The answer ───────────────────────────────────────────────────────────────

/** What `final_answer` is for in schema mode — the tool's description, and
 *  the contract every nudge restates. */
export const SCHEMA_ANSWER_CONTRACT =
  "Your FINAL answer: the structured object the caller asked for. Call final_answer exactly once, when the work is done — it ends your run. " +
  "Fill every required field with real values, never a placeholder or an empty string.";

/**
 * Top-level `required` properties of a JSON Schema that `input` leaves out.
 * The SDK's `jsonSchema()` validates nothing by itself, so this is the one
 * check the `final_answer` tool makes before accepting an object: a missing
 * required field is refused as a tool error the model must answer, instead
 * of reaching the caller as `undefined`.
 */
export function missingRequired(schema: unknown, input: unknown): string[] {
  const s = schema as { required?: unknown } | null;
  if (!s || typeof s !== "object" || !Array.isArray(s.required)) return [];
  const obj = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  return (s.required as unknown[]).filter((k): k is string => typeof k === "string" && obj[k] === undefined);
}

/**
 * A last-resort structured answer built from the model's own free text, for
 * the schema-mode salvage path. A model that ends a turn with prose — a
 * refusal ("I can't help with that"), or a bare narration — but never calls
 * `final_answer`, and produces no object under the forced turn either, would
 * otherwise fail the whole run with its words lost (free-text mode already
 * relays the last text; schema mode left the person an opaque engine error).
 * Relay it instead: the text goes into a free string field named like a reply
 * (`text`, `answer`, …; a required one first), and every OTHER required field
 * gets a minimal valid value for its type. Only such a field: a schema
 * without one is read by code (a `status` enum, a verdict), where prose in
 * the wrong field passes for a value. Returns undefined then, and the caller
 * keeps the hard failure.
 */
const PREFERRED_TEXT_FIELDS = ["text", "answer", "reply", "response", "message", "summary", "content", "output"];
export function answerFromText(schema: unknown, text: string): Record<string, unknown> | undefined {
  const s = schema && typeof schema === "object" ? (schema as { properties?: unknown; required?: unknown }) : null;
  const props = s && s.properties && typeof s.properties === "object" ? (s.properties as Record<string, { type?: unknown; enum?: unknown }>) : null;
  if (!props) return undefined;
  const required = Array.isArray(s!.required) ? (s!.required as unknown[]).filter((k): k is string => typeof k === "string") : [];
  const holdsText = (k: string) => props[k]?.type === "string" && props[k]?.enum === undefined;
  const field = PREFERRED_TEXT_FIELDS.find((k) => required.includes(k) && holdsText(k)) ?? PREFERRED_TEXT_FIELDS.find(holdsText);
  if (!field) return undefined;
  const out: Record<string, unknown> = { [field]: text };
  for (const k of required) {
    if (k in out) continue;
    const t = props[k]?.type;
    out[k] = t === "array" ? [] : t === "object" ? {} : t === "number" || t === "integer" ? 0 : t === "boolean" ? false : "";
  }
  return out;
}

/** `final_answer` in schema mode: the reply shape as the tool's input, the
 *  object it is called with as its result. A call that leaves out a
 *  required field is refused, and the model answers again. */
export function schemaAnswerTool(schema: unknown, ai: { tool: (def: any) => any; jsonSchema: (schema: any) => unknown }): any {
  return ai.tool({
    description: SCHEMA_ANSWER_CONTRACT,
    inputSchema: ai.jsonSchema(schema) as any,
    execute: async (input: unknown) => {
      const missing = missingRequired(schema, input);
      if (missing.length) {
        throw new Error(`final_answer refused: missing required field(s): ${missing.join(", ")}. Call it again with EVERY required field.`);
      }
      return input;
    },
  });
}
