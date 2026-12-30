import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { ArtifactsCapability } from "../../../capabilities.js";
import { defineStep, type StepContext } from "../../../core.js";
import { isImageType, listedFileSchema, loadListedFiles, loadRunAttachments, type ListedFile } from "../../../ai/attachments.js";
import { encodeId, idProblem, threadAttachments, type SessionsCapability } from "../../../session-store.js";
import { startLocal } from "../../../shell.js";
import { grantTools, schemaAnswerTool, wrapToolsWithEmit } from "../../../agent-tools.js";
import type { LlmGrant, LlmGrants } from "../../../llm.js";
import type { TurnDoor, TurnDoorsCapability } from "../../../turn-doors.js";
import { AGENT_PINS, sandboxCommand, type AgentPin } from "../../../agent-launcher/agents.js";
import { bootEnv } from "../../../env.js";
import type { JobsCapability } from "../../../jobs.js";
import { planTexts, planUpdate } from "../job/status.js";
import { AcpClient, type AcpUpdate, type PermissionOutcome, type PermissionRequest } from "./_client.js";
import { currentModel, pickModel, readModels, type AgentModels } from "./_models.js";
import { isAuthRequired, signInRequired, type AuthMethod } from "./_sign-in.js";

/**
 * One turn of a LOCAL coding agent over the Agent Client Protocol — Claude
 * Code, Codex, goose, Gemini CLI, Antigravity, opencode, or any command that
 * speaks ACP on stdio. The agent brings its own model, login and tools;
 * strut hands it a folder and a prompt and records what it did.
 *
 * - `agent`: a preset name (ACP_PRESETS) or a command line.
 * - `session`: strut's name for the thread. The agent mints its own session
 *   id; the step keeps the pair under <dataDir>/acp/sessions/ and resumes it
 *   with session/load when the agent supports that. A different agent on the
 *   same session name starts a fresh thread.
 * - `mode`: how much the agent may do — plan (look only), edit (edit files,
 *   no commands), auto (anything). Set as the agent's own session mode when
 *   it offers one that matches, and enforced again on every
 *   session/request_permission: what the mode doesn't allow is refused, and
 *   the refusals come back as `denied` plus an `ask`, so a host can offer
 *   to rerun the turn with more room.
 * - `model`: one of the models the agent offers (acp/models), set for the
 *   session before the prompt (./_models.ts: its model config option, or the
 *   older session/set_model); one it doesn't offer is ignored, and unset the
 *   agent runs on its own default. The output's `model` is what the turn
 *   ran on, as the agent last said, so a turn on the default names it.
 * - `agentTools`, `approve`: strut's own tools, built as the `agent` step
 *   builds them (src/agent-tools.ts) with the run's MCP servers (unless
 *   `mcp: false`), and served to the agent over MCP for this turn
 *   (src/turn-doors.ts): they run in strut, as the run's person; those in
 *   `approve` record a proposal. With `session`, they may hand on the files
 *   strut's thread of that name carried in earlier turns, as strut's own
 *   agent's tools do. A job they start runs on this agent (`ctx.acpAgent`),
 *   on the turn's `model` (`ctx.acpModel`).
 * - `schema`: the reply's shape, as the `final_answer` tool; `object` is
 *   what the agent last called it with.
 * - `system`: the thread's system prompt. An agent that takes one
 *   (`sessionCapabilities.systemPrompt`, Claude's adapter) gets it as its
 *   own, after its built-in one, on every session/new and session/load:
 *   the agent process starts afresh each turn and keeps none, so the
 *   thread's FIRST `system`, kept in the session record, goes every turn,
 *   as strut's own agent replays its first. Any other agent has it head
 *   the thread's first message.
 * - `opening`: what a thread starts from, before the first turn's prompt,
 *   and again when `openingKey` changes.
 * - `attachments`: the files on the prompt, after its text, picked as the
 *   agent step's are. Each is a `resource_link` to where strut saved it
 *   (`file://`, which every ACP agent takes and opens with its own tools),
 *   and an image comes as an `image` block before its link when the agent
 *   takes images (`promptCapabilities.image`), so its model sees it.
 *
 * Each tool call is a `step.start`/`step.end` under this step's path, and
 * each stretch of the agent's prose a `message` pair, so a run's event
 * stream reads as the conversation as it happens.
 *
 * The `agent` step runs this step's `run` when it is handed an `agent`
 * (plans/agent-containers.md §9.1): one turn's code for both.
 *
 * An agent the person is not signed in to (ACP's auth_required) fails the
 * turn `sign_in:` with what signs them in (./_sign-in.ts): strut runs no
 * sign-in and never handles a credential.
 *
 * In container mode (the run has a sandbox, plans/agent-containers.md §4) the
 * agent starts in the run's sandbox: a preset from the agent programs
 * volume (src/agent-launcher/agents.ts), a command line as it is. Its model
 * calls go through a gateway grant billed to the run's person, in its
 * variables alone and revoked when the turn ends (§6); with none, the turn
 * fails `no_login:`. Its MCP door is on the address a sandbox reaches strut at.
 */

/** In `local` mode: the adapters through `npx` at their pins (an unpinned
 *  `npx -y` reuses whatever is cached), the rest as the person installed
 *  them. In container mode a pinned one starts from the agent programs
 *  volume instead (`parseAgent`). */
const npx = (p: AgentPin) => ["npx", "-y", `${p.package}@${p.version}`];
export const ACP_PRESETS: Record<string, string[]> = {
  claude: npx(AGENT_PINS.claude),
  codex: npx(AGENT_PINS.codex),
  goose: ["goose", "acp"],
  gemini: ["gemini", "--acp"],
  antigravity: ["agy", "acp"],
  opencode: ["opencode", "acp"],
};

/** What a person reads for each preset. */
export const AGENT_TITLES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  goose: "Goose",
  gemini: "Gemini CLI",
  antigravity: "Google Antigravity",
  opencode: "opencode",
};

/** How long a turn's grant lasts at most. It is revoked when the turn ends. */
const GRANT_HOURS = 12;

type Mode = "plan" | "edit" | "auto";

/** Each agent names its modes differently; the first one it offers wins. */
const MODE_IDS: Record<Mode, string[]> = {
  plan: ["plan", "read-only", "chat"],
  edit: ["acceptEdits", "workspace-write", "smart_approve", "default"],
  auto: ["bypassPermissions", "agent-full-access", "auto"],
};

/** What a preset starts with on a job's turn, so it keeps the to-do list
 *  the job's card draws (its `plan` updates). Claude Code offers its task
 *  tools only to Claude 4 models and older, or with this set: on Sonnet
 *  5.5 a turn asked to keep a list found no tool for it (checked
 *  2026-12-09, claude-agent-acp 0.93.0). */
const JOB_ENV: Record<string, Record<string, string>> = { claude: { CLAUDE_CODE_ENABLE_TODO_TOOLS: "1" } };

/** On a job's turn, last in its message: what strut's own agent hears
 *  first (agent.ts `trackChecklist`), for an agent that keeps its own to-do
 *  list. Claude Code keeps its task tools behind its tool search, so
 *  unasked it writes no list (a four-step turn, 2026-12-09). */
export const CHECKLIST_NOTE =
  "[checklist] The person watching this job sees only its card until the turn ends, and the card shows your to-do list. " +
  "Unless this turn is a single step, write its steps in your to-do list before any other tool, and mark each one as it moves on.";

/** ACP tool kinds a mode lets through when the agent asks. */
const ALLOWED_KINDS: Record<Mode, Set<string> | "all"> = {
  plan: new Set(["read", "search", "think", "fetch"]),
  edit: new Set(["read", "search", "think", "fetch", "edit", "delete", "move"]),
  auto: "all",
};

/** The command for `agent`: a preset, or a command line. `sandbox`: in a
 *  run's sandbox, where a preset starts from the agent programs volume. */
export function parseAgent(agent: string, sandbox = false): string[] {
  const name = agent.trim();
  const preset = ACP_PRESETS[name];
  if (preset && sandbox) {
    const pin = (AGENT_PINS as Record<string, AgentPin>)[name];
    if (!pin) throw new Error(`acp/prompt: ${name} can't run in a sandbox: it has no npm package to install`);
    return sandboxCommand(pin);
  }
  if (preset) return preset;
  // A command line: whitespace-separated, double quotes group.
  const parts = agent.match(/"[^"]*"|\S+/g) ?? [];
  return parts.map((p) => (p.startsWith('"') ? p.slice(1, -1) : p));
}

/**
 * The one of strut's tools (`served`) a permission request asks about, if
 * any. An agent names an MCP tool by its server and its name — Claude Code's
 * adapter as `mcp__strut__job_list`, kind "other", in the title, the
 * request's `name` and `_meta.claudeCode.toolName` — and strut's door is the
 * server `strut`. strut gates its own tools itself (the grants, `approve`),
 * so a mode never refuses one.
 */
export function strutToolOf(req: PermissionRequest, served: ReadonlySet<string>): string | undefined {
  const call = req.toolCall as PermissionRequest["toolCall"] & { name?: unknown; _meta?: { claudeCode?: { toolName?: unknown } } };
  for (const said of [call.name, call._meta?.claudeCode?.toolName, call.title]) {
    if (typeof said !== "string") continue;
    const m = /^(?:mcp__)?strut(?:__|[./:_])(.+)$/.exec(said.trim());
    if (m && served.has(m[1]!)) return m[1];
  }
  return undefined;
}

export function decidePermission(mode: Mode, req: PermissionRequest): PermissionOutcome & { allowed: boolean } {
  const kind = req.toolCall.kind ?? "other";
  const allowed = ALLOWED_KINDS[mode] === "all" || (ALLOWED_KINDS[mode] as Set<string>).has(kind);
  const pick = (kinds: string[]) => req.options.find((o) => kinds.includes(o.kind));
  const option = allowed ? pick(["allow_once", "allow_always"]) : pick(["reject_once", "reject_always"]);
  return option ? { outcome: "selected", optionId: option.optionId, allowed } : { outcome: "cancelled", allowed };
}

/** `cost`: the session total the agent last reported (ACP usage is cumulative), so a turn reports only its own.
 *  `openingKey`: the key of the opening the thread was last sent.
 *  `system`: the thread's system prompt, its first turn's.
 *  `plan`: the texts of the to-do list the thread's last turn left (job/status.ts `planTexts`), so the next turn's card tells its own steps from the ones carried over. */
type SessionRecord = { agent: string; sessionId: string; cost?: number; openingKey?: string; system?: string; plan?: string[] };

/** What the agent reads of one of strut's tools' results, at most: about the
 *  25,000 tokens Claude Code takes from one MCP tool by default. Cut where it
 *  is made (`capToolOutput`), so a long list keeps its head and tail. */
const TOOL_RESULT_MAX_CHARS = 100_000;

async function readSession(file: string): Promise<SessionRecord | null> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as SessionRecord;
  } catch {
    return null;
  }
}

const textOf = (content: unknown): string => {
  if (!content) return "";
  if (Array.isArray(content)) return content.map(textOf).join("");
  const c = content as Record<string, any>;
  if (c.type === "text") return c.text ?? "";
  if (c.type === "content") return textOf(c.content);
  if (c.type === "diff") return `${c.path ?? ""}\n${c.newText ?? ""}`;
  return "";
};

const clip = (s: string, n = 4000) => (s.length > n ? `${s.slice(0, n)}… (${s.length - n} more)` : s);

/** The files a turn puts on its prompt (`attachments`), read from the run's
 *  artifacts as the agent step reads them: the run's launch files, or the
 *  ones listed, held to the same caps. None for a step called as a tool:
 *  the files stay with its caller. */
async function promptFiles(want: boolean | ListedFile[], ctx: StepContext): Promise<Array<{ name: string; mediaType: string; bytes: Buffer; savedAt: string }>> {
  const list = ctx.agentTool ? [] : Array.isArray(want) ? want : want ? (ctx.attachments ?? []) : [];
  if (!list.length) return [];
  const artifacts = (ctx.services as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
  if (!artifacts) throw new Error("acp/prompt: attachments are files of the run, and this run has no artifacts capability to read them from");
  try {
    return Array.isArray(want) ? await loadListedFiles(artifacts, ctx.runId, want) : await loadRunAttachments(artifacts, ctx.runId, ctx.attachments ?? []);
  } catch (err) {
    throw new Error(`acp/prompt: attachments: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** One file as ACP prompt blocks: its link, after its image when the agent shows images. */
function fileBlocks(f: { name: string; mediaType: string; bytes: Buffer; savedAt: string }, images: boolean): unknown[] {
  const link = { type: "resource_link", uri: pathToFileURL(f.savedAt).href, name: f.name, mimeType: f.mediaType, size: f.bytes.length };
  return images && isImageType(f.mediaType) ? [{ type: "image", mimeType: f.mediaType, data: f.bytes.toString("base64") }, link] : [link];
}

const EXAMPLE = `- id: work
  type: acp/prompt
  config:
    agent: claude
    cwd: "{{ input.repo }}"
    prompt: "{{ input.prompt }}"
    session: "{{ $job }}"
    mode: edit`;

export default defineStep({
  type: "acp/prompt",
  description:
    "Hand one turn to a LOCAL coding agent over ACP (Agent Client Protocol) and return its reply: Claude Code, Codex, goose, Gemini CLI, Antigravity, opencode, or any command that speaks ACP. " +
    "The agent uses its own login, model and tools in `cwd`. `session` continues a thread across turns. `mode`: plan = look only, edit = edit files (commands only inside the agent's own sandbox), auto = anything; " +
    "what the mode refuses comes back in `denied` with an `ask`. An agent the person is not signed in to fails the turn `sign_in:` with the command that signs them in. `agentTools` and `approve` give it strut's tools as the agent step's do, over MCP for the turn; with `schema` it answers through `final_answer`, returned as `object`. The run's files go on the prompt (`attachments`) as links, an image shown too when the agent takes images. " +
    "Output: { text, object?, session?, stopReason, artifacts (files it changed), denied, ask?, toolCalls, cost?, model? (what the turn ran on, as the agent said: { id, name }) }\n\n" +
    EXAMPLE,
  input: z.object({
    agent: z
      .string()
      .min(1)
      .default("claude")
      .describe(`a preset (${Object.keys(ACP_PRESETS).join(", ")}) or the command line of any ACP agent`),
    cwd: z.string().min(1).describe("absolute path of the folder the agent works in"),
    prompt: z.string().min(1).describe("what to do this turn"),
    session: z.string().optional().describe("This strut server's name for the thread; the same name next turn continues it"),
    mode: z.enum(["plan", "edit", "auto"]).default("edit").describe("plan: look only. edit: edit files; commands only inside the agent's own sandbox. auto: anything"),
    model: z.string().optional().describe("one of the models the agent offers (acp/models), by id: set for the session before the prompt. Ignored when the agent doesn't offer it; unset, the agent runs on its own default"),
    env: z
      .record(z.string(), z.string())
      .optional()
      .describe("the agent process's whole environment beyond the shell basics (PATH, HOME, TMPDIR, the locale): nothing of the server's reaches it, so a key the agent needs goes here"),
    agentTools: z
      .array(z.string())
      .default([])
      .describe(
        "strut's tools for the agent, as the agent step's `agentTools`: registry step types (globs too) and `mcp/<server>/<tool>`, served with the run's MCP servers over MCP for this turn. They run in strut, as the run's person. An agent that takes no HTTP MCP server gets none (a warning)",
      ),
    approve: z
      .array(z.string())
      .default([])
      .describe("those among agentTools the person decides first, as the agent step's `approve`: a call records a proposal and does not run"),
    mcp: z
      .boolean()
      .default(true)
      .describe("the run's MCP servers (the caller's, `POST …/run { mcp }`) among strut's tools for the agent, as the agent step's `mcp`; `false` leaves them out, for the agent and for what it launches through its tools"),
    schema: z
      .any()
      .optional()
      .describe("a JSON Schema for the reply: it becomes the `final_answer` tool's input, and `object` is what the agent last called it with (absent when it never did: then `text`)"),
    system: z
      .string()
      .optional()
      .describe("the thread's system prompt: an agent that takes one (Claude's) gets it as its own, after its built-in one, every turn — the thread's first, kept with the session; any other has it head the thread's first message"),
    opening: z
      .string()
      .optional()
      .describe("what a thread starts from (the pages it reads first): put before `prompt` on the thread's first turn — every turn without `session` — and again when `openingKey` changes"),
    openingKey: z
      .string()
      .optional()
      .describe("with `opening`: it is sent again on the turn this differs from the key of the turn that last sent it (a job's kind)"),
    attachments: z
      .union([z.boolean(), z.array(listedFileSchema)])
      .default(true)
      .describe(
        "the files on the prompt, after its text, as the agent step's `attachments`: `true`, the files the run was launched with; `false`, none; a LIST, those files of the run's artifacts (at most 10, 5 MB an image, 15 MB together). Each is a link to where strut saved it, which the agent opens with its own tools; an image is also shown to its model when the agent takes images. Called as a tool, the step sends none",
      ),
  }),
  output: z.object({
    text: z.string(),
    object: z.unknown().optional().describe("with `schema`: what the agent last called final_answer with"),
    session: z.string().optional(),
    stopReason: z.string(),
    artifacts: z
      .array(z.object({ id: z.string(), title: z.string(), kind: z.string(), path: z.string() }))
      .describe("files the agent changed this turn, relative to cwd"),
    denied: z.array(z.object({ title: z.string(), kind: z.string(), plan: z.string().optional() })),
    ask: z.object({ message: z.string() }).optional(),
    toolCalls: z.number(),
    cost: z.number().optional().describe("this turn's spend in USD, when the agent reports it"),
    model: z
      .object({ id: z.string(), name: z.string() })
      .optional()
      .describe("the model the turn ran on, as the agent last said: its id and what a person reads. Absent when the agent names none"),
  }),
  async run(cfg, ctx: StepContext) {
    const inSandbox = !!ctx.sandbox;
    const [cmd, ...args] = parseAgent(cfg.agent, inSandbox);
    if (!cmd) throw new Error("acp/prompt: `agent` is empty");
    if (cfg.session !== undefined) {
      const problem = idProblem(cfg.session);
      if (problem) throw new Error(`acp/prompt: session ${problem}`);
    }
    const mode = cfg.mode as Mode;
    // Read before the agent starts, so a file that is not the run's fails the step at once.
    const files = await promptFiles(cfg.attachments, ctx);
    const dataDir = (ctx.services as { dataDir?: string } | undefined)?.dataDir ?? join(tmpdir(), "strut");
    const sessionsDir = join(dataDir, "acp", "sessions");
    const sessionFile = cfg.session ? join(sessionsDir, `${encodeId(cfg.session)}.json`) : null;

    const emit = (ctx.emit ?? (async () => {})) as unknown as (e: Record<string, unknown>) => Promise<void>;
    const base = ctx.path ?? "acp";
    // One counter with strut's tools' own events (wrapToolsWithEmit), so the paths stay in order.
    const calls = { n: 0 };
    const nextPath = (name: string) => `${base}/${String(++calls.n).padStart(3, "0")}-${name}`;

    // Prose arrives in chunks; a tool call (or the end) closes the stretch.
    let message = "";
    let reply = "";
    const flush = async () => {
      if (!message.trim()) return (message = "");
      const path = nextPath("message");
      await emit({ type: "step.start", path, stepType: "message" });
      await emit({ type: "step.end", path, stepType: "message", output: message });
      reply += (reply ? "\n\n" : "") + message.trim();
      message = "";
    };

    // On a job's turn the agent's own to-do list (ACP's `plan`) is the
    // job's checklist, as strut's own agent's job/status is (job/status.ts
    // `planUpdate`). Never a sub-agent's: the card's list is the turn's own.
    // Claude's adapter sends each plan twice; one that says nothing new is
    // not sent again. Claude Code keeps its list across a thread's turns:
    // the steps the turn before left (`earlierPlan`, from the session
    // record) are marked as an earlier turn's, and this turn's list is kept
    // for the next (`planNow`, saved with the record as it changes).
    const job = ctx.agentTool ? undefined : ctx.job;
    const notify = job ? (ctx.services as { jobs?: JobsCapability } | undefined)?.jobs?.notify : undefined;
    let lastPlan: string | undefined;
    let earlierPlan: ReadonlySet<string> | undefined;
    let planNow: string[] | undefined;
    let savePlan = async () => {};

    const tools = new Map<string, { path: string; title: string; kind: string; started: number; locations?: unknown; rawInput?: unknown }>();
    // Files the agent changed this turn, from its edit calls' locations: the turn's artifacts.
    const changed = new Set<string>();
    // The agent may report paths under the cwd's real path (/private/var for /var on macOS).
    const roots = [cfg.cwd, (() => { try { return realpathSync(cfg.cwd); } catch { return cfg.cwd; } })()];
    const rel = (p: string) => {
      if (!isAbsolute(p)) return p;
      const root = roots.find((r) => p === r || p.startsWith(r + sep));
      return root ? relative(root, p) : p;
    };
    const noteLocations = (kind: string, locations: unknown) => {
      if (!["edit", "delete", "move"].includes(kind) || !Array.isArray(locations)) return;
      for (const l of locations as Array<{ path?: unknown }>) {
        if (typeof l?.path !== "string") continue;
        changed.add(rel(l.path));
      }
    };
    const denied: Array<{ title: string; kind: string; plan?: string }> = [];
    let toolCalls = 0;
    let cost: number | undefined;
    // The agent's models and the one its session is on (./_models.ts): from
    // session/new or load, a set, and any change it reports during the turn.
    let models: AgentModels | undefined;
    let loading = false; // session/load replays history; none of it is this turn
    let queue = Promise.resolve();
    const later = (fn: () => Promise<void>) => (queue = queue.then(fn).catch(() => {}));

    const onUpdate = (_sid: string, u: AcpUpdate) => {
      if (loading) return;
      later(async () => {
        switch (u.sessionUpdate) {
          case "agent_message_chunk":
            message += textOf(u.content);
            break;
          case "tool_call": {
            await flush();
            toolCalls++;
            const id = String(u.toolCallId);
            const title = String(u.title ?? "tool");
            const kind = String(u.kind ?? "other");
            const path = nextPath(kind);
            tools.set(id, { path, title, kind, started: Date.now(), locations: u.locations, rawInput: u.rawInput });
            await emit({ type: "step.start", path, stepType: `tool:${kind}`, input: { title, rawInput: u.rawInput }, toolCallId: id });
            if (u.status === "completed" || u.status === "failed") await finishTool(id, u);
            break;
          }
          case "tool_call_update": {
            const t = tools.get(String(u.toolCallId));
            if (t && typeof u.title === "string") t.title = u.title;
            if (t && u.locations) t.locations = u.locations;
            // Adapters often fill the input in after the call starts.
            if (t && u.rawInput !== undefined) t.rawInput = u.rawInput;
            if (t && typeof u.kind === "string") t.kind = u.kind;
            if (u.status === "completed" || u.status === "failed") await finishTool(String(u.toolCallId), u);
            break;
          }
          case "usage_update": {
            const amount = (u.cost as { amount?: number } | undefined)?.amount;
            if (typeof amount === "number") cost = amount;
            break;
          }
          case "config_option_update":
            models = readModels(u) ?? models;
            break;
          case "plan": {
            const update = job && notify ? planUpdate(u.entries, ctx.runId, earlierPlan) : undefined;
            const said = JSON.stringify(update);
            if (job && notify && update && said !== lastPlan) {
              lastPlan = said;
              notify(job, update);
              planNow = planTexts(u.entries);
              await savePlan();
            }
            break;
          }
        }
      });
    };

    const finishTool = async (id: string, u: AcpUpdate) => {
      const t = tools.get(id);
      if (!t) return;
      tools.delete(id);
      if (u.status === "completed") noteLocations(t.kind, u.locations ?? t.locations);
      const out = clip(textOf(u.content) || (u.rawOutput !== undefined ? JSON.stringify(u.rawOutput) : ""));
      if (u.status === "failed") {
        await emit({ type: "step.error", path: t.path, stepType: `tool:${t.kind}`, input: { title: t.title, rawInput: t.rawInput }, error: { message: out || `${t.title} failed` }, toolCallId: id });
      } else {
        await emit({ type: "step.end", path: t.path, stepType: `tool:${t.kind}`, output: { title: t.title, input: t.rawInput, output: out }, durationMs: Date.now() - t.started, toolCallId: id });
      }
    };

    /** The names of strut's tools served this turn. */
    const served = new Set<string>();
    const onPermission = (req: PermissionRequest) => {
      // strut's own tools are strut's to gate (strutToolOf), whatever the mode.
      const decision = decidePermission(strutToolOf(req, served) ? "auto" : mode, req);
      if (!decision.allowed) {
        const kind = req.toolCall.kind ?? "other";
        const raw = (req.toolCall.rawInput ?? tools.get(req.toolCall.toolCallId)?.rawInput) as { plan?: unknown } | undefined;
        // Leaving plan mode is how an agent says "here is my plan, may I do it?" — keep the plan.
        const plan = kind === "switch_mode" && typeof raw?.plan === "string" ? raw.plan : undefined;
        denied.push({ title: req.toolCall.title ?? "a tool", kind, ...(plan ? { plan } : {}) });
      }
      const { allowed: _a, ...outcome } = decision;
      return outcome as PermissionOutcome;
    };

    // In a sandbox the agent's model calls go through a grant (§6): its
    // variables on top of the step's own, for this turn alone.
    const grants = inSandbox ? (ctx.services as { llm?: LlmGrants } | undefined)?.llm : undefined;
    const grant: LlmGrant | null = grants ? await grants.grant({ name: ctx.path ?? "acp", hours: GRANT_HOURS }) : null;
    if (inSandbox && !grant) {
      throw new Error(`no_login: ${cfg.agent} has no model login in a sandbox, and this strut has no gateway grant for this run`);
    }
    const release = async () => {
      if (grant) await grants!.revoke(grant.id).catch((e: unknown) => console.warn(`[acp/prompt] grant ${grant.id} not revoked:`, e));
    };
    const jobEnv = notify ? JOB_ENV[cfg.agent.trim()] : undefined;
    const env = grant || jobEnv ? { ...jobEnv, ...cfg.env, ...grant?.env } : cfg.env;

    // Started the run's way (`ctx.startProgram`, src/shell.ts), with the
    // shell basics plus the step's own env: never the server's (STRUT_* keys,
    // provider keys).
    const start = ctx.startProgram ?? startLocal;
    let agent;
    try {
      agent = start({ cmd, args, cwd: cfg.cwd, ...(env ? { env } : {}), stdin: true });
    } catch (e) {
      await release();
      throw e;
    }
    const client = new AcpClient(agent, cmd, { update: onUpdate, permission: onPermission });

    // strut's tools for this turn (src/agent-tools.ts), built as the agent
    // step builds them, with this run's context, and served to the agent
    // over MCP at a door that closes when the turn ends (src/turn-doors.ts).
    // Only for an agent that takes an HTTP MCP server: any other gets none.
    let answer: { object: unknown } | undefined;
    let door: TurnDoor | undefined;
    let closeMcp: (() => Promise<void>) | undefined;
    let grantedToolCtx: StepContext | undefined;
    const serveTools = async (http: boolean): Promise<unknown[]> => {
      if (!cfg.agentTools.length && !(cfg.mcp && ctx.mcp?.length) && cfg.schema == null) return [];
      const doors = (ctx.services as { turnDoors?: TurnDoorsCapability } | undefined)?.turnDoors;
      if (!http) {
        console.warn(`[acp/prompt] ${cmd} takes no HTTP MCP server (mcpCapabilities.http): it gets none of strut's tools`);
        return [];
      }
      if (!doors) {
        console.warn("[acp/prompt] this run has no turn doors (ctx.services.turnDoors): the agent gets none of strut's tools");
        return [];
      }
      const granted = await grantTools({ agentTools: cfg.agentTools, approve: cfg.approve, mcp: cfg.mcp, ...(cfg.session ? { session: cfg.session } : {}) }, ctx, {
        maxChars: () => TOOL_RESULT_MAX_CHARS,
        step: "acp/prompt",
      });
      // The files strut's thread of this name carried in earlier turns (the
      // agent step's ACP turns record theirs) are in the agent's own thread,
      // so its tools may hand them on (job/start), after this run's: as
      // strut's own agent's do. Not on the prompt again: the agent has them.
      const sessions = cfg.session ? (ctx.services as { sessions?: SessionsCapability } | undefined)?.sessions : undefined;
      const earlier = sessions ? threadAttachments(await sessions.turns(cfg.session!)) : [];
      if (granted.toolCtx && earlier.length) granted.toolCtx.attachments = [...(granted.toolCtx.attachments ?? []), ...earlier];
      // A job this turn starts runs on this agent too, on the model picked
      // for the turn (job/start).
      if (granted.toolCtx) {
        grantedToolCtx = granted.toolCtx;
        granted.toolCtx.acpAgent = cfg.agent;
        if (cfg.model) granted.toolCtx.acpModel = cfg.model;
      }
      const tools: Record<string, any> = { ...granted.tools };
      if (cfg.schema != null) {
        const { tool, jsonSchema } = await import("ai");
        const final = schemaAnswerTool(cfg.schema, { tool, jsonSchema });
        const run = final.execute;
        final.execute = async (input: unknown, opts: unknown) => {
          const object = await run(input, opts);
          answer = { object };
          return object;
        };
        tools["final_answer"] = final;
      }
      wrapToolsWithEmit(tools, ctx, calls);
      const mcp = await granted.connect({ taken: Object.keys(tools), secretValues: [], calls });
      closeMcp = mcp.close;
      Object.assign(tools, mcp.tools);
      for (const name of Object.keys(tools)) served.add(name);
      door = doors.open({
        tools,
        // The agent in a sandbox reaches strut at the address a sandbox does.
        ...(inSandbox ? { sandbox: true } : {}),
        instructions:
          "strut's tools for this turn: each runs on the strut server, as the person whose turn this is." +
          (cfg.schema != null ? " End the turn by calling final_answer with your answer: it is the reply the person gets." : ""),
      });
      if (!door) {
        console.warn("[acp/prompt] this strut server has no address the agent can reach its tools at (it is not listening, and has no public URL): the agent gets none");
        return [];
      }
      return [{ type: "http", name: "strut", url: door.url, headers: Object.entries(door.headers).map(([name, value]) => ({ name, value })) }];
    };

    // Cancel: the runner flips control to "cancelling"; tell the agent once, then stop waiting.
    let sessionId = "";
    let cancelSent = false;
    // What initialize said, for a turn the agent refuses until its person signs in.
    let authMethods: AuthMethod[] = [];
    let agentInfo: { name?: string; title?: string } | undefined;
    const watch = setInterval(() => {
      if (cancelSent || ctx.control?.state !== "cancelling" || !sessionId) return;
      cancelSent = true;
      client.notify("session/cancel", { sessionId });
    }, 300);

    try {
      const init = await client.request("initialize", {
        protocolVersion: 1,
        // `auth.terminal`: the sign-ins a person runs in a terminal are listed
        // too (Claude Code's lists none otherwise). strut runs none of them.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: true } },
        clientInfo: { name: "strut", version: "1" },
      });
      authMethods = Array.isArray(init?.authMethods) ? init.authMethods : [];
      agentInfo = init?.agentInfo;
      const canLoad = Boolean(init?.agentCapabilities?.loadSession);
      const takesSystem = Boolean(init?.agentCapabilities?.sessionCapabilities?.systemPrompt);
      // The agent's own system prompt, with strut's after it (an unstable ACP field, from an RFD).
      const systemPrompt = (text: string | undefined) => (takesSystem && text ? { systemPrompt: { mode: "append", content: [{ type: "text", text }] } } : {});
      const given = cfg.system?.trim() || undefined;
      const images = Boolean(init?.agentCapabilities?.promptCapabilities?.image);
      const mcpServers = await serveTools(Boolean(init?.agentCapabilities?.mcpCapabilities?.http));

      const saved = sessionFile ? await readSession(sessionFile) : null;
      let modes: { availableModes?: Array<{ id: string }> } | undefined;
      if (saved && saved.agent === cfg.agent && canLoad) {
        loading = true;
        try {
          // The thread keeps its first system prompt; one from before it was kept takes this turn's.
          const res = await client.request("session/load", { sessionId: saved.sessionId, cwd: cfg.cwd, mcpServers, ...systemPrompt(saved.system ?? given) });
          sessionId = saved.sessionId;
          modes = res?.modes;
          models = readModels(res);
        } catch (e) {
          // Not signed in: the thread stays as it is for the turn after.
          if (isAuthRequired(e)) throw e;
          // Gone on the agent's side (cleared, another machine): start over below.
        } finally {
          await queue;
          loading = false;
        }
      }
      // A thread the agent starts afresh: no session, a new one, or one it lost.
      const fresh = !sessionId;
      const system = fresh ? given : (saved?.system ?? given);
      if (!sessionId) {
        const res = await client.request("session/new", { cwd: cfg.cwd, mcpServers, ...systemPrompt(system) });
        sessionId = res.sessionId;
        modes = res?.modes;
        models = readModels(res);
      }
      const resumed = !!saved && saved.sessionId === sessionId;
      const priorCost = resumed ? (saved.cost ?? 0) : 0;
      const priorPlan = resumed ? saved.plan : undefined;
      if (priorPlan?.length) earlierPlan = new Set(priorPlan);
      const save = async (total?: number) => {
        if (!sessionFile) return;
        await mkdir(sessionsDir, { recursive: true });
        await writeFile(
          sessionFile,
          JSON.stringify({ agent: cfg.agent, sessionId, cost: total ?? cost ?? priorCost, ...(cfg.openingKey !== undefined ? { openingKey: cfg.openingKey } : {}), ...(system ? { system } : {}), ...((planNow ?? priorPlan) ? { plan: planNow ?? priorPlan } : {}) } satisfies SessionRecord),
        );
      };
      await save();
      savePlan = () => save();

      const offered = new Set((modes?.availableModes ?? []).map((m) => m.id));
      const modeId = MODE_IDS[mode].find((id) => offered.has(id));
      if (modeId) await client.request("session/set_mode", { sessionId, modeId }).catch(() => {});
      if (cfg.model && models) models = await pickModel(client, sessionId, models, cfg.model);
      const activeModel = currentModel(models);
      if (grantedToolCtx && activeModel?.id) grantedToolCtx.acpModel = activeModel.id;

      // The opening: the thread's first turn, and the turn its key changes.
      // An agent that takes no system prompt has the system head it.
      const opening = cfg.opening?.trim();
      const open = !!opening && (fresh || saved?.openingKey !== cfg.openingKey);
      const head = [fresh && !takesSystem ? system : undefined, open ? opening : undefined].filter(Boolean);
      const text = [...head, cfg.prompt].join("\n\n");
      const note = notify ? [{ type: "text", text: CHECKLIST_NOTE }] : [];
      const prompt = [{ type: "text", text }, ...files.flatMap((f) => fileBlocks(f, images)), ...note];
      const result = await client.request("session/prompt", { sessionId, prompt });
      await queue;
      await flush();
      // A turn the run cancelled is not a result: checkpoint() raises the
      // canonical CancelledError, so the partial reply is never journaled as
      // a success (the exec step does the same after an aborted child).
      if (result?.stopReason === "cancelled" && ctx.control?.state === "cancelling") await ctx.control.checkpoint();
      if (cost !== undefined) await save(cost);
      const turnCost = cost === undefined ? undefined : Math.round(Math.max(0, cost - priorCost) * 1e6) / 1e6;

      const ran = currentModel(models);
      const plans = denied.filter((d) => d.plan).map((d) => d.plan!);
      const kept = denied.filter((d) => d.kind !== "switch_mode").map((d) => d.title);
      const ask = denied.length
        ? {
            message: [
              ...plans.map((p) => `The agent has a plan and wants to carry it out:\n\n${p.trim()}`),
              ...(kept.length ? [`This turn ran in ${mode} mode, which kept the agent from: ${kept.join("; ")}.`] : []),
              "Run it again with more room if that's fine.",
            ].join("\n\n"),
          }
        : undefined;
      return {
        text: reply,
        ...(answer ? { object: answer.object } : {}),
        ...(cfg.session ? { session: cfg.session } : {}),
        stopReason: String(result?.stopReason ?? "end_turn"),
        artifacts: [...changed].map((p) => ({ id: p, title: p, kind: "code", path: p })),
        denied,
        ...(ask ? { ask } : {}),
        toolCalls,
        ...(turnCost !== undefined ? { cost: turnCost } : {}),
        ...(ran ? { model: ran } : {}),
      };
    } catch (e) {
      if (!isAuthRequired(e)) throw e;
      const name = cfg.agent.trim();
      throw signInRequired({
        agent: name,
        title: (Object.hasOwn(AGENT_TITLES, name) ? AGENT_TITLES[name] : undefined) ?? agentInfo?.title ?? agentInfo?.name ?? basename(cmd),
        // In a sandbox the person runs nothing: its login is the grant.
        ...(inSandbox ? {} : { line: [cmd, ...args], path: cfg.env?.["PATH"] ?? bootEnv()["PATH"] }),
        methods: authMethods,
      });
    } finally {
      clearInterval(watch);
      // The turn is over: its door and token open nothing from here.
      door?.close();
      await client.close();
      await closeMcp?.();
      await release();
    }
  },
});
