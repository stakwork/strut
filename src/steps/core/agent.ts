import { z } from "zod";
import type { ArtifactsCapability, SecretsCapability } from "../../capabilities.js";
import { attachmentParts, listedFileSchema, loadListedFiles, loadRunAttachments, type ListedFile } from "../../ai/attachments.js";
import { applyToolWrappers } from "../../extensions.js";
import { loadAieo, resolveModel, createWebTools, modelProvider, stepAuth, type ResolvedModel } from "../../llm.js";
import { idProblem, type OpenSession, type SessionTurn, type SessionsCapability } from "../../session-store.js";
import type { ToolResultOutput } from "@ai-sdk/provider-utils";
import { accessedNodesOf, defineStep, isFirstParty, mediaOf, messagesOf, stopOf, takeUsage, usageOf, type McpServer, type RunAttachment, type StepContext, type StepRegistry, withAccessedNodes, withMedia, withMessages, withUsage, workflowOf } from "../../core.js";
import { GATE_NOTE, gatedSchema, proposalResultLines, proposalsOf, proposeCall } from "../../proposals.js";
import { isCancelledError } from "../../run-control.js";
import { AGENT_RETAIN, cachedSystem, compactAtFromEnv, compactionMessage, overMark, resultCapChars, stripExecute, summarize } from "../../compaction.js";
import { globToRegExp } from "../../closure.js";
import { parseStepRef } from "../../step-ref.js";
import { nameInsidePackage, stepInPackage } from "../../package-lookup.js";
import { connectMcpTools } from "../../mcp-servers.js";
import { withinReach } from "../../reach.js";
import { outputTooBig } from "../../output-cap.js";
import { guardEscapes } from "../../escaped-errors.js";
import { liftedArtifacts } from "../../artifact-refs.js";
import { capToolOutput } from "../../chat-store.js";
import { gatedByDefault, grantsTool, mcpGrantName, MCP_GRANT_PREFIX, resolveRegistration, type McpRegistry } from "../../mcp-registry.js";
import { isSystemWorkflow, SYSTEM_WRITER } from "../../system-workflows.js";
import { resolveStep } from "../registry.js";
import { usageFromResult, usageFromSteps, usageForCost, addUsage, emptyUsage, reportedCost, type TokenUsage } from "../../pricing.js";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, dirname, isAbsolute, sep } from "node:path";
import os from "node:os";

/**
 * Core AGENT step: a general tool-using agent loop (Vercel AI SDK
 * `ToolLoopAgent`). It explores a working directory (`cwd`) with a built-in set
 * of general-purpose tools and either:
 *   - calls a terminal `final_answer` tool and returns its text (`finalAnswer`
 *     mode — a free-form output contract the caller defines), or
 *   - calls that same tool with a STRUCTURED object matching a JSON Schema
 *     (`schema` mode: the schema is the tool's input, the step returns the
 *     object), or
 *   - just returns the final assistant text (neither set).
 *
 * Both answer modes end on a TOOL CALL, never on an output grammar over the
 * loop. The SDK's `Output.object` (Anthropic `output_config.format`) forbids
 * any free text, so at the "I'm done" moment a model that wants to narrate
 * cannot, and substitutes the cheapest tool call instead — observed live on
 * Sonnet 5.5 as `true` / `echo done` repeated until the step cap, and
 * reproduced direct to the provider. A terminal tool leaves the text free;
 * the grammar is only used for the forced final-answer turn — one request,
 * no loop, the model told not to call tools — where it is safe.
 *
 * The tools are general (work on any codebase / working dir), so the step is
 * domain-agnostic: point it at a `cwd`, give it a `system` + `prompt`, and
 * optionally restrict the toolset with `toolFilter`. Anything domain-specific
 * (e.g. how to frame a particular workspace) lives in the CALLER's prompts.
 *
 * Built-in tools: repo_overview, file_summary, fulltext_search, bash,
 * str_replace_based_edit_tool (view/create/str_replace/insert files, sandboxed
 * to cwd), web_search and web_fetch (every provider, via aieo: native on
 * anthropic; Exa-backed search — needs EXA_API_KEY — and a guarded HTTP
 * fetch elsewhere). `final_answer` is added
 * automatically in finalAnswer and schema mode and is always available
 * regardless of `toolFilter`.
 *
 * Provider-direct via the AI SDK, resolved through aieo (anthropic | openai |
 * google | openrouter | xai | maple | numes | tokenfactory), lazy-loaded. Needs the provider's key in env
 * (ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY / OPENROUTER_API_KEY /
 * XAI_API_KEY / MAPLE_API_KEY / NUMES_API_KEY / TOKENFACTORY_API_KEY) and `git` + `rg` on PATH for the repo tools. Output: { result, object?, steps, usage, cost }
 * (+ `messages` in the OUTPUT only when `returnMessages` is set). The full
 * session — system prompt, task prompt, every generated turn — is ALWAYS
 * recorded on the step's `step.end` event as `messages` (`buildSession` +
 * `withMessages`, the marker the runner lifts; invisible to templates and
 * downstream steps), so every agent transcript is in the run log without
 * bloating the data flow. `usage` is the aggregated
 * token counts across the whole agent loop
 * and `cost` is its dollar cost at the provider's rates (see ../../pricing.ts).
 *
 * With `session` set the step CONTINUES a thread (plans/agent-sessions.md):
 * it holds that session from the first model call to the commit, starts from
 * the thread's system prompt and messages, and appends this turn on success.
 * The run log then records the turn; the session store holds the thread.
 */

// ── tool helpers (pure: take cwd, and the run's StartProgram, as arguments) ───
// Shell plumbing (capture/runCmd/runShell + env scrubbing) lives in shell.ts,
// shared with the chat builder's bash tool.

import { runCmd, runShellProcess, killGroups, maskSecretValues, startLocal, type Leftover, type ProcessResult, type StartProgram } from "../../shell.js";
import { serveSshAgent } from "../../ssh-agent.js";
import { bootEnv } from "../../env.js";

/** Immediate subdirs of `cwd` that are git repos. */
function listRepos(cwd: string): string[] {
  if (!existsSync(cwd)) return [];
  return readdirSync(cwd, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(cwd, e.name, ".git")))
    .map((e) => e.name)
    .sort();
}

/** Directories that are build output / dependencies / generated noise: shown in
 *  the tree (so the agent knows they exist) but NEVER expanded — their contents
 *  would be high-token, low-signal. */
const NOISE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", "target", "vendor",
  "coverage", "__pycache__", ".venv", "venv", ".next", ".nuxt", ".svelte-kit",
  ".turbo", ".cache", "migrations", ".gradle", "Pods", ".terraform", "__snapshots__",
]);

/** Default budgets for the adaptive repo map (see `repoTree`). */
const REPO_MAP_MAX_LINES = 200; // deepen until a depth busts this, then step back
const REPO_MAP_MAX_DEPTH = 8; // never go deeper than this regardless of budget
const REPO_MAP_MAX_CHARS = 12000; // final hard backstop

interface TreeNode {
  dirs: Map<string, TreeNode>;
  files: Set<string>;
}

/** Build a full directory tree from a flat path list. */
function buildTree(files: string[]): TreeNode {
  const root: TreeNode = { dirs: new Map(), files: new Set() };
  for (const f of files) {
    const parts = f.split("/").filter(Boolean);
    if (!parts.length) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let next = node.dirs.get(seg);
      if (!next) {
        next = { dirs: new Map(), files: new Set() };
        node.dirs.set(seg, next);
      }
      node = next;
    }
    node.files.add(parts[parts.length - 1]);
  }
  return root;
}

/** Render the tree to `maxDepth` levels (root entries = level 1). A `NOISE_DIRS`
 *  directory is shown but never expanded; a directory beyond `maxDepth` is shown
 *  collapsed (name only). */
function renderTreeAtDepth(root: TreeNode, maxDepth: number): string {
  const lines: string[] = [];
  const walk = (node: TreeNode, level: number) => {
    for (const name of [...node.dirs.keys()].sort()) {
      lines.push(`${"  ".repeat(level - 1)}${name}/`);
      if (NOISE_DIRS.has(name)) continue; // collapse noise dirs
      if (level < maxDepth) walk(node.dirs.get(name)!, level + 1);
    }
    for (const name of [...node.files].sort()) {
      lines.push(`${"  ".repeat(level - 1)}${name}`);
    }
  };
  walk(root, 1);
  return lines.join("\n");
}

/**
 * Adaptive directory tree: always show the root (depth 1, every top-level dir +
 * file), then iteratively deepen — try depth 2, 3, … — keeping the deepest
 * rendering that stays under `maxLines`, and stepping back one when a depth busts
 * the budget. Noise dirs (build/deps/generated) are collapsed at every depth.
 * Pure + git-free so it's unit-testable. Returns the chosen text + depth.
 */
export function repoTree(
  files: string[],
  opts: { maxLines?: number; maxDepth?: number } = {},
): { text: string; depth: number } {
  const maxLines = opts.maxLines ?? REPO_MAP_MAX_LINES;
  const maxDepth = opts.maxDepth ?? REPO_MAP_MAX_DEPTH;
  const root = buildTree(files);

  let best = renderTreeAtDepth(root, 1); // root always shown, even if over budget
  let depth = 1;
  for (let d = 2; d <= maxDepth; d++) {
    const rendered = renderTreeAtDepth(root, d);
    if (rendered.split("\n").length > maxLines) break; // too many → keep previous depth
    best = rendered;
    depth = d;
  }
  return { text: best, depth };
}

/** A high-level map of the working dir: `git ls-files` across every git-repo
 *  subdir (prefixed), or — if `cwd` is itself a single repo / plain dir — its
 *  own tracked files. Rendered as an adaptive-depth tree (see `repoTree`), so
 *  even a huge monorepo stays within a token budget. No `tree` binary needed. */
async function getRepoMap(cwd: string, start: StartProgram): Promise<string> {
  const repos = listRepos(cwd);
  const files: string[] = [];
  if (repos.length) {
    for (const repo of repos) {
      try {
        const listing = await runCmd("git", ["ls-files"], join(cwd, repo), 10000, 500000, start);
        for (const f of listing.split("\n").filter(Boolean)) files.push(`${repo}/${f}`);
      } catch {
        /* skip a repo that fails to list */
      }
    }
  } else {
    try {
      const listing = await runCmd("git", ["ls-files"], cwd, 10000, 500000, start);
      for (const f of listing.split("\n").filter(Boolean)) files.push(f);
    } catch {
      /* not a git repo */
    }
  }
  if (!files.length) return "No tracked files found";

  const { text, depth } = repoTree(files);
  const header = `(${files.length} tracked files; tree shown to depth ${depth}; build/dependency/migration dirs collapsed)\n`;
  const out = header + text;
  return out.length > REPO_MAP_MAX_CHARS ? out.slice(0, REPO_MAP_MAX_CHARS) + "\n\n[... output truncated ...]" : out;
}

/** Max chars returned for a file summary before truncation. */
const FILE_SUMMARY_MAX_CHARS = 12000;

/** Max chars returned by `bash` before truncation. Matched to
 *  FILE_VIEW_MAX_CHARS: `cat`-ing a file through bash and `view`-ing it are the
 *  same retrieval, so they get the same budget — the agent legitimately needs
 *  large output (a lockfile, a full test log, a big JSON response). This is a
 *  context-budget cap, not a crash guard: the agent loop keeps every tool result
 *  in the message history for the whole run, so it is sized to one big
 *  retrieval (~125k–250k tokens at 2–4 chars/token — a 2.5-hour transcript)
 *  rather than going to a V8-string-limit-sized ceiling. Same default as
 *  exec's maxOutputChars. This is the CEILING: the cap a run applies is
 *  `min(this, the window's headroom)` — `resultCapChars`, src/compaction.ts —
 *  so one result always fits in the room above the compaction mark (176k
 *  chars on a 1M window at the default 0.9; plans/compaction.md §4). */
const BASH_MAX_CHARS = 500_000;

/** Is an executable named `bin` on PATH? Unix-style — the agent's tools already
 *  assume a unix env (git/rg/bash). Used to skip a tool whose CLI isn't present
 *  (e.g. `file_summary` when `stakgraph` isn't installed). */
function isOnPath(bin: string): boolean {
  const dirs = (bootEnv().PATH ?? "").split(":");
  return dirs.some((d) => d && existsSync(join(d, bin)));
}

/** Structural summary of a file via the `stakgraph` AST CLI: `stakgraph "<file>"`
 *  in `cwd`. For code it returns imports + every function/class signature with
 *  line ranges + call edges; for config/data files it returns the content. Only
 *  used when `stakgraph` is on PATH (see `isOnPath`). */
async function stakgraphSummary(filePath: string, cwd: string, start: StartProgram): Promise<string> {
  if (!existsSync(join(cwd, filePath))) return "File not found";
  try {
    return await runCmd("stakgraph", [filePath], cwd, 15000, FILE_SUMMARY_MAX_CHARS, start);
  } catch (e) {
    return `Error summarizing file: ${(e as Error).message}`;
  }
}

/** Ripgrep across cwd, grouped by file with hit counts + line numbers. */
async function fulltextSearch(query: string, cwd: string, start: StartProgram): Promise<string> {
  if (!existsSync(cwd)) return "Working directory does not exist";
  let raw: string;
  try {
    raw = await runCmd("rg", ["--glob", "!dist", "--ignore-file", ".gitignore", "-n", query, "./"], cwd, 5000, 10000, start);
  } catch (e) {
    return `Error searching: ${(e as Error).message}`;
  }
  if (raw === "No matches found") return `No matches found for "${query}"`;
  const byFile: Record<string, number[]> = {};
  for (const line of raw.split("\n").filter(Boolean)) {
    const m = line.match(/^([^:]+):(\d+):/);
    if (m) (byFile[m[1]] ??= []).push(parseInt(m[2], 10));
  }
  const out = Object.entries(byFile)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([file, ls]) => `${ls.length}\t${file} (lines: ${ls.join(", ")})`)
    .join("\n");
  return out.length > 10000 ? out.slice(0, 10000) + "\n\n[... truncated ...]" : out;
}

/** A neutral listing of the working dir's immediate entries, prepended to the
 *  prompt so the agent knows the layout without a first tool call. Any
 *  interpretation of that layout belongs in the caller's `system`/`prompt`.
 *  An empty dir still gets its absolute path: a model told "write report.md
 *  into your working directory" otherwise guesses one (`/work`). Only an
 *  agent with a file built-in gets it (`filesInReach` in `run`). */
export function buildPreamble(cwd: string): string {
  if (!existsSync(cwd)) return "";
  const entries = readdirSync(cwd, { withFileTypes: true })
    .filter((e) => !e.name.startsWith("."))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
  if (!entries.length) return `Working directory (${cwd}) is empty.`;
  return `Working directory (${cwd}) contains:\n` + entries.map((e) => `- ${e}`).join("\n");
}

// ── file editing tool (str_replace_based_edit_tool) ────────────────────────────

/** Max chars returned by a `view` before truncation — the ceiling; the step
 *  passes the window-derived cap (see BASH_MAX_CHARS). */
const FILE_VIEW_MAX_CHARS = 500_000;

/** The Anthropic text-editor tool's input shape (also used by the generic
 *  fallback for non-anthropic providers). All commands operate on a path that
 *  MUST resolve inside `cwd`. */
export interface TextEditInput {
  command: "view" | "create" | "str_replace" | "insert";
  path: string;
  file_text?: string;
  insert_line?: number;
  new_str?: string;
  insert_text?: string;
  old_str?: string;
  view_range?: number[];
}

/** A file this tool must not read as text: a NUL byte in its first 8 KB (git's
 *  own test). Read as UTF-8, a PNG is ~its size in replacement characters, and
 *  the model then carries that in every later request. */
function binaryFile(target: string): string | null {
  const head = readFileSync(target).subarray(0, 8192);
  return head.includes(0) ? `Error: binary file (${statSync(target).size} bytes) — this tool reads text only` : null;
}

/** Resolve a tool-supplied path against one or more allowed roots and refuse
 *  anything that escapes all of them (directory-traversal / absolute-path guard).
 *  Relative paths are resolved against the primary root (`roots[0]`). */
function resolveInCwd(p: string, roots: string | string[]): string {
  const rootList = (Array.isArray(roots) ? roots : [roots]).map((r) => resolve(r));
  const target = resolve(isAbsolute(p) ? p : join(rootList[0], p));
  if (!rootList.some((root) => target === root || target.startsWith(root + sep))) {
    throw new Error(`path "${p}" escapes the working directory`);
  }
  return target;
}

/**
 * Pure handler for the str_replace-based text editor tool: view / create /
 * str_replace / insert, sandboxed to `cwd`. Mirrors Anthropic's tool contract
 * (1-indexed line numbers, exactly-one-match str_replace, `insert_line` 0 =
 * top-of-file) so it backs both the provider-defined anthropic tool and the
 * generic fallback. Returns a human-readable string (errors as `Error: …`).
 */
export function textEdit(input: TextEditInput, roots: string | string[], maxChars = FILE_VIEW_MAX_CHARS): string {
  let target: string;
  try {
    target = resolveInCwd(input.path, roots);
  } catch (e) {
    return `Error: ${(e as Error).message}`;
  }

  switch (input.command) {
    case "view": {
      if (!existsSync(target)) return "Error: File not found";
      if (statSync(target).isDirectory()) {
        const entries = readdirSync(target, { withFileTypes: true })
          .filter((e) => !e.name.startsWith("."))
          .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
          .sort();
        return entries.length ? entries.join("\n") : "(empty directory)";
      }
      const binary = binaryFile(target);
      if (binary) return binary;
      const lines = readFileSync(target, "utf-8").split("\n");
      let start = 1;
      let end = lines.length;
      if (Array.isArray(input.view_range) && input.view_range.length === 2) {
        start = Math.max(1, input.view_range[0]);
        end = input.view_range[1] === -1 ? lines.length : input.view_range[1];
      }
      const out = lines
        .slice(start - 1, end)
        .map((l, i) => `${start + i}: ${l}`)
        .join("\n");
      return out.length > maxChars ? out.slice(0, maxChars) + "\n\n[... output truncated ...]" : out;
    }

    case "create": {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, input.file_text ?? "");
      return `Successfully created ${input.path}`;
    }

    case "str_replace": {
      if (!existsSync(target)) return "Error: File not found";
      const binary = binaryFile(target);
      if (binary) return binary;
      const content = readFileSync(target, "utf-8");
      const old = input.old_str ?? "";
      const count = old ? content.split(old).length - 1 : 0;
      if (count === 0)
        return "Error: No match found for replacement. Please check your text and try again.";
      if (count > 1)
        return `Error: Found ${count} matches for replacement text. Please provide more context to make a unique match.`;
      writeFileSync(target, content.replace(old, input.new_str ?? ""));
      return "Successfully replaced text at exactly one location.";
    }

    case "insert": {
      if (!existsSync(target)) return "Error: File not found";
      const binary = binaryFile(target);
      if (binary) return binary;
      const lines = readFileSync(target, "utf-8").split("\n");
      const at = input.insert_line ?? 0;
      if (at < 0 || at > lines.length)
        return `Error: insert_line ${at} is out of range (0-${lines.length})`;
      lines.splice(at, 0, input.insert_text ?? "");
      writeFileSync(target, lines.join("\n"));
      return `Successfully inserted text after line ${at}`;
    }

    default:
      return `Error: unknown command "${(input as { command?: string }).command}"`;
  }
}

// ── tool plumbing (agentTools + per-call run-event emit) ───────────────────────

/** Tool-call name from a registry step type: tool names can't contain slashes
 *  (`browser/click` → `browser_click`), so we sanitize for the LLM and map back. */
function toolNameFor(stepType: string): string {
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

/**
 * Classify how a finalAnswer-mode tool loop ended. The AI SDK loop stops on
 * ANY turn with no tool call — including a mid-task narration ("now let's
 * copy this…"), observed live losing a 62-minute research session whose
 * deliverable needed two more tool calls.
 *  - "done"      — final_answer was called; nothing to salvage.
 *  - "nudge"     — stopped tool-lessly WITH budget remaining: resume the real
 *                  tool loop once (it can still finish file work), telling the
 *                  model to continue or call final_answer.
 *  - "exhausted" — the step budget is spent: only a no-tools forced answer
 *                  turn is possible.
 */
export function classifyFinalAnswerStop(
  finalFound: boolean,
  stepsUsed: number,
  maxSteps: number,
): "done" | "nudge" | "exhausted" {
  if (finalFound) return "done";
  return stepsUsed < maxSteps ? "nudge" : "exhausted";
}

/**
 * Schema-mode counterpart of that check. In structured mode the SDK loop
 * ends on ANY tool-less turn and parses that turn AS the object, so a model
 * that narrates or bails early hands back a schema-valid object whose
 * required strings are empty or filler. Observed live in a hill-climb: 3 of
 * 8 authoring generations returned `summary: ""` at 5-8 of 200 steps, and
 * one of them echoed a version it never got round to publishing — the
 * finalAnswer-mode nudge would have caught all three, but it never ran in
 * schema mode. Returns the names of top-level REQUIRED string properties
 * whose value is missing, blank, or a filler token; empty when the object
 * is usable (or the schema declares no required strings to check).
 */
const FILLER_VALUE = /^(placeholder|todo|tbd|n\/?a|none|null|unknown|string|\.\.\.|-+)[.!]?$/i;
export function degenerateSchemaFields(schema: unknown, output: unknown): string[] {
  const s = schema as { properties?: Record<string, { type?: unknown }>; required?: unknown } | null;
  if (!s || typeof s !== "object" || !Array.isArray(s.required)) return [];
  const props = s.properties ?? {};
  const obj = (output && typeof output === "object" ? output : {}) as Record<string, unknown>;
  const bad: string[] = [];
  for (const key of s.required as unknown[]) {
    if (typeof key !== "string" || props[key]?.type !== "string") continue;
    const v = obj[key];
    if (typeof v !== "string" || !v.trim() || FILLER_VALUE.test(v.trim())) bad.push(key);
  }
  return bad;
}

/**
 * The answer a terminal loop produced: the OUTPUT of the newest executed
 * `final_answer` call (its text in finalAnswer mode, the object in schema
 * mode), or undefined when no step called it. A refused call (input that
 * did not parse, or the tool's own refusal) is a `tool-error`, not a result,
 * and a step with one answers nothing, whatever else it called: the model
 * reads the refusal and answers again. On 2026-11-21 one step held the real
 * answer, refused for malformed JSON, and a second `final_answer` call
 * `{ text: "x" }`, which ran: a person was sent "x".
 */
export function finalAnswerOf(steps: Array<{ content?: any[] }>): unknown {
  for (const step of [...steps].reverse()) {
    const calls = (step.content ?? []).filter((c: any) => c.toolName === "final_answer");
    if (calls.some((c: any) => c.type === "tool-error")) continue;
    const fa = calls.find((c: any) => c.type === "tool-result");
    if (fa) return (fa as { output?: unknown }).output;
  }
  return undefined;
}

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
 * The no-op loop guard. A model that has finished but is not producing its
 * answer tends to mark time with the cheapest tool call it has — `true`,
 * `echo done` — and once a few identical turns sit in the history it repeats
 * them: three swarm runs of the `job` workflow burned 65, 90 and 493 calls
 * that way (2026-09-30). After this many consecutive steps that are ONE
 * identical tool call with an identical result, the next step offers only
 * `final_answer` (no tools at all in text mode), so the only moves left are
 * to answer or to stop. Identical RESULTS keep a legitimate poll (same
 * command, changing output) out of it.
 */
export const NOOP_LOOP_STREAK = 3;

/**
 * How many trailing steps are the same single (tool, input, output). A step
 * with no tool call, several, or a call without a result ends the streak.
 */
export function identicalTailCalls(steps: Array<{ content?: any[] }>): number {
  let n = 0;
  let key: string | undefined;
  for (const step of [...steps].reverse()) {
    const content = step.content ?? [];
    const calls = content.filter((c: any) => c.type === "tool-call");
    if (calls.length !== 1) break;
    const result = content.find((c: any) => c.type === "tool-result" && c.toolCallId === calls[0].toolCallId);
    if (!result) break;
    const k = JSON.stringify([calls[0].toolName, calls[0].input, result.output]);
    if (key !== undefined && k !== key) break;
    key = k;
    n++;
  }
  return n;
}

/** What `final_answer` is for in schema mode — the tool's description, and
 *  the contract every nudge restates. */
const SCHEMA_ANSWER_CONTRACT =
  "Your FINAL answer: the structured object the caller asked for. Call final_answer exactly once, when the work is done — it ends your run. " +
  "Fill every required field with real values, never a placeholder or an empty string.";

/**
 * How many times a mid-stream CONNECTION failure may be resumed before the
 * step gives up. Each continuation replays the whole conversation so far, so
 * this is bounded work, not a spin: the step budget (`maxSteps`) still caps
 * total tool calls, and a genuinely dead endpoint fails the classifier's
 * transient test and throws on the first try.
 */
const MAX_STREAM_ERROR_CONTINUATIONS = 5;

/**
 * Distinguishes a mid-stream CONNECTION death from a real API failure.
 *
 * Once the response headers are in, the SDK's own request-level retry is out
 * of the picture — if the body stream then dies (undici raises a bare
 * `TypeError: terminated`), every result promise on the stream rejects, so an
 * unguarded loop discards the entire session. Observed live: a 34-tool-call
 * case-law research step lost ~12 minutes in when its streaming response
 * socket dropped.
 *
 * Only connection-level faults are resumable. Auth failures, 400s, and schema
 * errors are deterministic — retrying them just burns the budget, so they must
 * still throw. Aborts are excluded deliberately: a paused or cancelled run
 * surfaces as an abort, and resuming one would defeat run control.
 */
export function isTransientStreamError(err: unknown): boolean {
  // Run control wins over recovery: a cancelled run must die, not resume.
  // Checked up front and by identity, not by message sniffing, so a reworded
  // CancelledError can never start looking transient.
  if (isCancelledError(err)) return false;
  const seen = new Set<unknown>();
  for (let e: any = err; e && !seen.has(e); e = e.cause) {
    seen.add(e);
    const msg = String(e.message ?? e).toLowerCase();
    const code = String(e.code ?? "").toUpperCase();
    if (e.name === "AbortError" || msg.includes("abort")) return false;
    if (
      msg === "terminated" || // undici: response body stream died mid-flight
      msg.includes("fetch failed") ||
      msg.includes("socket hang up") ||
      msg.includes("premature close") ||
      msg.includes("connection closed") ||
      msg.includes("other side closed") ||
      code === "ECONNRESET" ||
      code === "ECONNABORTED" ||
      code === "EPIPE" ||
      code === "ETIMEDOUT" ||
      code === "UND_ERR_SOCKET" ||
      code === "UND_ERR_BODY_TIMEOUT" ||
      code === "UND_ERR_HEADERS_TIMEOUT"
    )
      return true;
  }
  return false;
}

/**
 * Read a stream to its end and return the error that ended it, if any.
 *
 * `consumeStream`'s `onError` hears only a stream that BROKE (a socket that
 * died mid-body). A request the provider refused — a 400 on a later step — or
 * a throw out of `prepareStep` (a cancel) is not a broken stream to the SDK:
 * it arrives as an `error` part, the stream closes normally and `steps`
 * resolves with what was banked, which reads exactly like a model that
 * stopped. Observed 2026-09-29: a 400 after one tool call was nudged, then
 * answered by a forced turn, and the step returned a result.
 */
export async function streamFailure(
  result: { stream: AsyncIterable<{ type: string; error?: unknown }> },
  tap?: ReplyTap,
): Promise<unknown> {
  let failure: unknown;
  try {
    for await (const part of result.stream) {
      if (part.type === "error") failure ??= part.error ?? new Error("the stream reported an error");
      else if (tap) await tap.part(part as any);
    }
  } catch (e) {
    failure ??= e ?? new Error("the stream broke");
  } finally {
    await tap?.flush();
  }
  return failure;
}

/** How often buffered reply text is written to the run log. */
export const REPLY_DELTA_MS = 50;

export interface ReplyTap {
  part(part: { type: string; id?: string; toolName?: string; delta?: string; text?: string }): Promise<void>;
  flush(): Promise<void>;
  /** The next stream is the structured answer as TEXT (the forced
   *  final-answer turn's `Output.object`): its `text-delta` parts are the
   *  object's JSON, read for `text` under a call key of its own. Schema mode
   *  only; until that stream's end. */
  object(): void;
}

/**
 * The reply, as the model writes it (plans/private-voice.md §3.4). Hooked
 * into `streamFailure`, so every stream the step reads — the loop, the nudge,
 * the forced answer — is tapped. Schema mode: the `tool-input-delta` parts
 * of `final_answer`, the partial JSON parsed for `text` (only what is new is
 * passed on), and for the forced final-answer turn (`object()`), which
 * streams the object as `text-delta` JSON, those parts the same way. Text
 * mode (no schema, no finalAnswer): `text-delta`. Each piece is a
 * `reply.delta` run event `{ path, call, text, reset? }`, buffered and
 * written about every `batchMs` (REPLY_DELTA_MS) and at the stream's end. A
 * new answer after text was said (a refused `final_answer`, a resumed
 * stream, the forced turn) starts with `reset: true`. A `final_answer` that
 * starts after another in the same model step was refused is passed over:
 * that step answers nothing (`finalAnswerOf`).
 */
export function createReplyTap(opts: {
  emit: (e: Record<string, unknown>) => Promise<void>;
  path: string;
  mode: "schema" | "text" | "none";
  parsePartialJson: (t: string) => Promise<{ value: unknown }>;
  /** How long text is buffered before it is written; REPLY_DELTA_MS. */
  batchMs?: number;
}): ReplyTap {
  const { emit, path, mode } = opts;
  const batchMs = opts.batchMs ?? REPLY_DELTA_MS;
  let call: string | undefined; // the call being streamed
  let raw = ""; // its input JSON so far
  let sent = 0; // chars of `text` already passed on
  let said = false; // any text emitted for an earlier call
  let resetNext = false;
  let objects = 0; // forced answers streamed as text so far (`object()`)
  let inObject = false; // this stream's `text-delta` parts are the answer's JSON
  let refused = false; // a `final_answer` of this model step was refused
  let buf = "";
  let bufCall = "";
  let bufReset = false;
  let timer: NodeJS.Timeout | undefined;
  let chain: Promise<void> = Promise.resolve();

  const write = () => {
    timer = undefined;
    if (!buf && !bufReset) return;
    const event = { type: "reply.delta", path, call: bufCall, text: buf, ...(bufReset ? { reset: true } : {}) };
    buf = "";
    bufReset = false;
    chain = chain.then(() => emit(event)).catch(() => {});
  };
  const push = (c: string, text: string) => {
    if (c !== bufCall && buf) write();
    bufCall = c;
    if (resetNext) {
      bufReset = true;
      resetNext = false;
    }
    buf += text;
    said = true;
    timer ??= setTimeout(write, batchMs);
  };
  /** A new answer starts: `c` is its call key. */
  const begin = (c: string) => {
    call = c;
    raw = "";
    sent = 0;
    resetNext = said;
  };
  /** More of the answer's JSON: pass on what is new of its `text`. */
  const take = async (c: string, more: string) => {
    raw += more;
    const { value } = await opts.parsePartialJson(raw);
    const t = (value as { text?: unknown } | undefined)?.text;
    if (typeof t === "string" && t.length > sent) {
      const piece = t.slice(sent);
      sent = t.length;
      push(c, piece);
    }
  };

  return {
    async part(p) {
      if (mode === "text") {
        if (p.type === "text-delta" && typeof p.text === "string" && p.text) push("text", p.text);
        return;
      }
      if (mode !== "schema") return;
      if (p.type === "start-step") {
        refused = false;
      } else if (p.type === "tool-error" && p.toolName === "final_answer") {
        refused = true;
      } else if (p.type === "tool-input-start" && p.toolName === "final_answer" && p.id) {
        inObject = false;
        if (refused) call = undefined;
        else begin(p.id);
      } else if (p.type === "tool-input-delta" && call && p.id === call && p.delta) {
        await take(call, p.delta);
      } else if (inObject && call && p.type === "text-delta" && typeof p.text === "string" && p.text) {
        await take(call, p.text);
      }
    },
    async flush() {
      if (timer) clearTimeout(timer);
      write();
      inObject = false;
      await chain;
    },
    object() {
      if (mode !== "schema") return;
      inObject = true;
      begin(`answer-${++objects}`);
    },
  };
}

/** Thrown when a stream ended in an error that no fallback may paper over. */
export class AgentStreamError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "AgentStreamError";
  }
}

/**
 * The error the step fails with for a stream that ended in one. A cancel
 * passes through untouched — run control reads it by identity. Anything else
 * is said in full: a run log records an error's `message` only, and the SDK
 * keeps a refused request's status and body on properties of the error (or
 * of the one it wraps: `cause`, a RetryError's `lastError`).
 */
export function streamError(err: unknown, stepsDone: number): unknown {
  if (isCancelledError(err)) return err;
  let http = "";
  const seen = new Set<unknown>();
  for (let e: any = err; e && typeof e === "object" && !seen.has(e); e = e.cause ?? e.lastError) {
    seen.add(e);
    if (e.statusCode == null && typeof e.responseBody !== "string") continue;
    const body = typeof e.responseBody === "string" ? e.responseBody.trim() : "";
    const shown = body.length > 2000 ? `${body.slice(0, 2000)}… [${body.length} chars]` : body;
    http = ` (HTTP ${e.statusCode ?? "?"}${shown ? `: ${shown}` : ""})`;
    break;
  }
  const said = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
  return new AgentStreamError(`agent failed after ${stepsDone} step(s): ${said}${http}`, err);
}

/** Sent as a user turn when resuming after a severed stream. The model cannot
 *  see where the cut fell, so it must be told what did and didn't happen. */
const STREAM_ERROR_NUDGE =
  "Your previous message was interrupted mid-stream by a transient connection error; " +
  "nothing after the interruption was received. Continue from where the conversation " +
  "actually is: any tool call you were about to make never executed — issue it now, and " +
  "do not repeat work already done or text already written.";

/** Truncate a tool's I/O for the run-event log (the full thing lives in the
 *  model transcript; the event log only needs a readable preview). */
function summarizeForEvent(v: unknown): string {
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
        (gated ? GATE_NOTE : ""),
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

/** The run's attachments (`ctx.attachments`) as user-message parts, read
 *  back from the run's artifacts. */
async function attachedParts(ctx: StepContext): Promise<unknown[]> {
  const artifacts = (ctx.services as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
  if (!artifacts) throw new Error("agent: this run has attachments but no artifacts capability to read them from");
  const loaded = await loadRunAttachments(artifacts, ctx.runId, ctx.attachments ?? []);
  return (await Promise.all(loaded.map((a) => attachmentParts(a, a.savedAt)))).flat();
}

/** The files the step lists (`attachments: [...]`, plans/human-steps.md
 *  §5.6.4) — read from the run's artifacts, held to the chat's caps — as
 *  user-message parts, and as the run records them. */
export async function listedParts(ctx: StepContext | undefined, list: ListedFile[]): Promise<{ files: RunAttachment[]; parts: unknown[] }> {
  if (!list.length) return { files: [], parts: [] };
  const artifacts = (ctx?.services as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
  if (!ctx || !artifacts) throw new Error("agent: attachments lists files of the run, and this run has no artifacts capability to read them from");
  let loaded: Awaited<ReturnType<typeof loadListedFiles>>;
  try {
    loaded = await loadListedFiles(artifacts, ctx.runId, list);
  } catch (err) {
    throw new Error(`agent: attachments: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    files: loaded.map((a) => ({ name: a.name, mediaType: a.mediaType, size: a.bytes.length, path: a.path })),
    parts: (await Promise.all(loaded.map((a) => attachmentParts(a, a.savedAt)))).flat(),
  };
}

/** The files a thread's turns carried (`SessionTurn.attachments`), newest
 *  turn first, each with the run whose artifacts hold it. */
function threadAttachments(turns: SessionTurn[]): RunAttachment[] {
  return [...turns].reverse().flatMap((t) => (t.attachments ?? []).map((a) => ({ ...a, runId: t.runId })));
}

/** The `tags` a turn's line keeps: the non-empty ones, or nothing. */
function turnTags(tags: Record<string, string> | undefined): Record<string, string> | undefined {
  const kept = Object.entries(tags ?? {}).filter(([, v]) => typeof v === "string" && v !== "");
  return kept.length ? Object.fromEntries(kept) : undefined;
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
function writerOf(ctx: StepContext | undefined): string {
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
/** `maskSecretValues` lives in shell.ts (shared with the exec step); re-exported
 *  here because it is part of the agent step's tested surface. */
export { maskSecretValues };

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

/** The share of the model's window past which a thread takes no more turns. */
const SESSION_FULL_AT = 0.9;

/** A tool call the provider ran itself (Anthropic's native web tools). */
const hasProviderExecutedCall = (m: any): boolean =>
  m?.role === "assistant" && Array.isArray(m.content) && m.content.some((p: any) => p?.type === "tool-call" && p.providerExecuted);

/**
 * Open `id` for one turn: take its lock, read the thread, and refuse a turn
 * the thread cannot take. Every refusal releases the lock.
 *
 *  - `session_mismatch:` — whether calls go through a gateway is fixed by
 *    the first turn: the gateway cannot round-trip the native web tools a
 *    direct turn may have used. The provider may change: each provider's
 *    converter drops the thinking it cannot verify, and the thread keeps it
 *    for its own. Not when a turn on another provider left that provider's
 *    own server-run tool blocks (Anthropic's web tools, direct only): no
 *    other provider can send them back.
 *  - `session_full:` — with compaction OFF (`STRUT_COMPACT_AT=1`): the last
 *    turn left the thread over `SESSION_FULL_AT` of the model's window, and
 *    the next one would outgrow it mid-loop. Said before any model call, not
 *    as a provider 400 on every later turn. With compaction on, the step
 *    summarizes the thread at open instead (plans/compaction.md §3).
 */
export async function openSession(
  id: string,
  ctx: StepContext | undefined,
  resolved: Pick<ResolvedModel, "provider" | "routed" | "contextLimit">,
  compactAt = 1,
): Promise<OpenSession> {
  const sessions = (ctx?.services as { sessions?: SessionsCapability } | undefined)?.sessions;
  if (!sessions || typeof sessions.open !== "function") {
    throw new Error("agent: session requires the sessions capability (ctx.services.sessions)");
  }
  const session = await sessions.open(id, { runId: ctx?.runId ?? "", path: ctx?.path ?? "" });
  // A turn the runner stopped waiting on (a force-cancel abandons a step that
  // never returns, run-control.ts) never reaches the step's `finally`: let go
  // when the run ends, or the thread's next turn is `session_busy:` until a
  // restart. A no-op once the step released it itself.
  ctx?.onRunEnd?.(() => session.release());
  const first = session.turns[0];
  const last = session.turns[session.turns.length - 1];
  let refusal = "";
  // Only what is still replayed counts: a compaction leaves the rest behind.
  const native = session.turns.find(
    (t) =>
      t.provider !== resolved.provider &&
      session.messages.slice(Math.max(t.offset, session.replayFrom), t.offset + t.count).some(hasProviderExecutedCall),
  );
  if (first && first.routed !== resolved.routed) {
    const how = (routed: boolean) => (routed ? "through the gateway" : "direct");
    refusal = `session_mismatch: session "${id}" began ${how(first.routed)}; this turn goes ${how(resolved.routed)}`;
  } else if (native) {
    refusal =
      `session_mismatch: session "${id}" holds ${native.provider}'s own server-run tool calls (turn ${native.turn}), ` +
      `which ${resolved.provider} cannot read`;
  } else if (compactAt >= 1 && last?.context && last.context.used > SESSION_FULL_AT * resolved.contextLimit) {
    refusal =
      `session_full: session "${id}" holds ${last.context.used} tokens of a ${resolved.contextLimit}-token window ` +
      `(over ${SESSION_FULL_AT * 100}%) — no room for another turn. Start a new session.`;
  }
  if (refusal) {
    session.release();
    throw new Error(refusal);
  }
  return session;
}

/** The transcript recorded for an agent session (`RunEvent.messages`): the
 *  system prompt, the task prompt as the model saw it (cwd preamble included),
 *  then every generated turn — AI SDK model messages, the shape a log store
 *  holds. Self-contained on purpose: a reader needs nothing else. */
export function buildSession(system: string, prompt: string, turns: unknown[]): unknown[] {
  return [{ role: "system", content: system }, { role: "user", content: prompt }, ...turns];
}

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

export function wrapToolsWithEmit(tools: Record<string, any>, ctx: StepContext | undefined, counter: { n: number } = { n: 0 }): void {
  applyToolWrappers(tools, ctx);
  if (!ctx?.emit || !ctx.path) return;
  const basePath = ctx.path;
  const emit = ctx.emit as unknown as (e: Record<string, unknown>) => Promise<void>;
  for (const [name, t] of Object.entries(tools)) {
    if (name === "final_answer") continue;
    const orig = t?.execute;
    if (typeof orig !== "function") continue;
    t.execute = async (input: unknown, opts: unknown) => {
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
  }
}

/** Quiet tool calls (none of them `job/status`) after which strut reminds a
 *  job's agent of its checklist; then twice as many, four times, … while it
 *  stays quiet (`trackChecklist`). */
export const CHECKLIST_EVERY = 10;

type ChecklistItem = { text: string; state: string };

/** What strut tells a job's agent about the checklist the person watching
 *  sees (`trackChecklist`): user-turn notes, each a `[checklist]` notice. */
export type Checklist = {
  /** After the turn's message: set the steps out before any other tool. */
  readonly first: string;
  /** A reminder is due: the loop stops after this step's tool results. */
  due(): boolean;
  /** The reminder now due, once; none when nothing is due. */
  take(): string | undefined;
};

/**
 * The checklist a job's agent keeps for the person watching (`job/status`
 * with `items`, drawn on the job's card). Only on a job's turn whose agent
 * holds `job/status`, and never for a sub-agent: the card's list is the
 * turn's own. Strut says two things, each as a note in the user's turn: after
 * the turn's message, to set the steps out before any other tool; and after
 * CHECKLIST_EVERY tool calls with no status call, the list as the person sees
 * it (or that they see none), again at 2×, 4×, … quiet calls. Any status call
 * starts the count over; a list whose steps are all done gets nothing.
 *
 * Where it is said is the point. The job prompt's sentence and the step's
 * description got a first call in one of three Pod Setup turns (2026-11-23),
 * and a reminder at the end of a tool's result was read and ignored at calls
 * 10 and 20 (strut#862, 2026-11-24): a model takes a tool's result as data,
 * never as instructions. A note after the results, in the user's turn, is
 * the end of the request, where an instruction moves the model most. Claude
 * Code keeps its to-do list current the same way. It is a user turn, not a
 * mid-conversation system message, because every provider and the gateway
 * take one: strut already sends that shape mid-turn (the stream-error nudge,
 * a compaction).
 */
export function trackChecklist(tools: Record<string, any>, ctx: StepContext | undefined): Checklist | undefined {
  const status = toolNameFor("job/status");
  if (!ctx?.job || ctx.agentTool || typeof tools[status]?.execute !== "function") return undefined;
  let items: ChecklistItem[] | undefined;
  let sent = false;
  let quiet = 0;
  let owed = false;
  for (const [name, t] of Object.entries(tools)) {
    if (name === "final_answer" || typeof t?.execute !== "function") continue;
    const run = t.execute;
    t.execute = async (input: unknown, opts: unknown) => {
      if (name === status) {
        items = (input as { items?: ChecklistItem[] } | null)?.items;
        sent = true;
        quiet = 0;
        owed = false;
      } else {
        const k = ++quiet / CHECKLIST_EVERY;
        const finished = !!items?.length && items.every((i) => i.state === "done");
        if (Number.isInteger(k) && (k & (k - 1)) === 0 && !finished) owed = true;
      }
      return run(input, opts);
    };
  }
  return {
    first:
      `[checklist] The person watching this job sees only its card until the turn ends. ` +
      `Unless this turn is a single step, set its steps out with ${status} (items) before any other tool, ` +
      `then send the list again each time a step moves on.`,
    due: () => owed,
    take: () => {
      if (!owed) return undefined;
      owed = false;
      if (!items?.length) {
        return (
          `[checklist] ${quiet} tool calls ${sent ? `since your last ${status}` : "into this turn"}, and the person watching sees no checklist. ` +
          `Unless the turn is a single step, send its steps with ${status} (items) now. This note needs no reply.`
        );
      }
      const list = items.map((i) => `${i.state}: ${i.text}`).join(" · ");
      return (
        `[checklist] ${quiet} tool calls since your last ${status}. The person watching sees: ${list}. ` +
        `If a step has moved on, send the whole list again. This note needs no reply.`
      );
    },
  };
}

const EXAMPLE = `- id: fix
  type: agent
  config:
    cwd: "{{ input.repo }}"
    system: "You are a careful engineer. Make the smallest change that fixes the problem."
    prompt: "The test suite fails with:\\n{{ test.stderr }}\\nFind the cause and fix it."
    finalAnswer: "A short report: what was wrong, what you changed, how you verified it."
    model: sonnet`;

/** The `bash` tool's result text for a finished command — the contract the
 *  tool has always had (exit 0 → stdout, plus a `[stderr]` section when there
 *  was any; exit 1 with no stderr → stdout or "No matches found", the grep
 *  idiom; anything else → `Command execution failed: …`), with the two ways a
 *  command is STOPPED named: the run cancelling (the loop's next checkpoint
 *  raises, so the model never reads this one) and `bashTimeoutMs`. Both kill
 *  the process group; whatever the command printed before that rides along. */
export function bashResult(res: ProcessResult, timeoutMs: number, cancelled: boolean): string {
  const printed = res.stderr || res.stdout;
  if (cancelled) return `Command cancelled: the run is being cancelled${printed ? `\n${printed}` : ""}`;
  if (res.timedOut) {
    return `Command execution failed: Error: Command timed out after ${timeoutMs}ms (its process group was killed)${printed ? `\n${printed}` : ""}`;
  }
  if (res.code === 0) return res.stdout + (res.stderr ? `\n[stderr]\n${res.stderr}` : "");
  if (res.code === 1 && !res.stderr) return res.stdout || "No matches found";
  const how = res.code === null ? `killed by ${res.signal}` : String(res.code);
  return `Command execution failed: Error: Command failed (${how}): ${res.stderr || res.stdout || "Unknown error"}`;
}

export default defineStep({
  type: "agent",
  description:
    `Autonomous tool-using sub-agent (AI SDK ToolLoopAgent) over a working dir: it explores and edits files with built-in tools (repo_overview, fulltext_search, bash, str_replace_based_edit_tool; web_search + web_fetch on any provider — native on anthropic, elsewhere Exa search via EXA_API_KEY plus a guarded HTTP fetch; file_summary when the \`stakgraph\` CLI is on PATH), plus any registry steps exposed through agentTools, and the tools of the MCP servers the run was launched with (\`mcp\`, on by default). ` +
    `Use it for open-ended work a fixed DAG can't express — diagnose and fix a codebase, drive an app, research a question — and always when a hard stop must still produce a deliverable; prefer the loop step for a fixed repeat. ` +
    `Keep arithmetic and format conversion out of its head: expose a tool step for it (e.g. timestamp hh:mm:ss / mm:ss / seconds → seconds, offsets, end times) or return a typed schema that code post-processes. ` +
    `It returns a free-form report (finalAnswer), a structured object (schema), or the final text. Needs the provider's key (secret store or env), and git + rg on PATH for the built-ins (toolFilter: ['none'] needs neither). Output: { result, object?, steps, usage, cost } (+ messages when returnMessages; + session: { id, turn, offset } when session is set; + stopped: { tool } when a tool ended the turn).\n\n` +
    EXAMPLE,
  input: z.object({
    cwd: z
      .string()
      .optional()
      .describe("working directory the tools operate in (default: the run's artifact dir, as exec's)"),
    system: z.string().describe("system prompt / agent persona"),
    prompt: z.string().describe("the user task driving the agent"),
    message: z
      .string()
      .optional()
      .describe(
        "The words this turn answers — the person's message — when `prompt` wraps them in more (a context line, a page, the servers to ask), usually \"{{ input.prompt }}\". The agent never reads it: the graph keeps it as the turn's text, so search finds what was said (with a `session`). Defaults to `prompt`.",
      ),
    session: z
      .string()
      .optional()
      .describe(
        'CONTINUE a conversation across runs: an id the CALLER supplies, usually "{{ input.session }}" (a uuid). The agent starts from that thread — its system prompt, fixed by the thread\'s first turn (this step\'s `system` is ignored after), and every earlier message — and appends this turn when it succeeds; a failed or cancelled turn appends nothing. Omit for a one-shot agent. Ids are GLOBAL: every run of every workflow naming the same id shares ONE thread, so a literal ("janitor-daily") is right only for an agent that should remember forever. Give each chained agent of a workflow its own id ("{{ input.session }}/review"); an agent without `session` starts cold every run. One turn at a time per id (a second fails with `session_busy:`). Letters, digits and ". _ -" in `/`-separated segments. Turns minutes apart want cacheTtl: 1h. To carry the FILES along too, give git/checkout a `workdir`.',
      ),
    retain: z
      .string()
      .optional()
      .describe(
        "What a compaction's summary must keep, word for word, in place of the default (the working directory, the files by path, the commands run, what was verified). Name the caller's own references — e.g. \"the chats read, by chat id; message uuids and links, verbatim\".",
      ),
    tags: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        "With a `session`: small strings kept on this turn's line in the thread, for a later step of the workflow to read back (`context/recent` keeps the hash of the section it sent, so an unchanged one is not sent again). The agent never reads them. Empty values are dropped.",
      ),
    finalAnswer: z
      .string()
      .optional()
      .describe("if set, a `final_answer` tool is added with this description; its text is the result. Omit when using `schema`."),
    schema: z
      .any()
      .optional()
      .describe("if set, a JSON Schema for STRUCTURED output: it becomes the `final_answer` tool's input, and the step returns the object the model called it with. Mutually exclusive with finalAnswer."),
    reply: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "A SCRIPTED turn, with `schema`: no model is called. This object is the answer, as if the model had called final_answer with it — committed to the `session` as that call, after `prompt`, so the thread's next turn reads the exchange — and the step returns it as `object`. strut's prepared turns use it (plans/package-seams.md §7).",
      ),
    toolFilter: z
      .array(z.string())
      .default([])
      .describe("subset of built-in tool names to enable; empty = all, ['none'] = no built-ins (only agentTools). (final_answer is always available in finalAnswer and schema mode.)"),
    agentTools: z
      .array(z.string())
      .default([])
      .describe(
        "registry step TYPES to expose as additional LLM tools (the 'tools are steps' model, e.g. ['gitsee/read-logs']). Entries may be glob patterns over step types ('jarvis/*' grants the whole namespace; new steps in it are picked up automatically). Each step's input schema becomes the tool schema and its run() is the executor, called with a nested ctx so every tool call emits a step.start/step.end run event (visible in the events panel). Merged ON TOP of the built-ins (not subject to toolFilter). Unknown types are skipped. Requires the runner-populated ctx.registry. A step whose output is marked withStop() (core.ts) ENDS THE TURN after that tool round: no further tool runs, and the model writes its answer from the results it has (the output gains `stopped: { tool }`).",
      ),
    approve: z
      .array(z.string())
      .default([])
      .describe(
        "registry step types among agentTools (globs as there) that need the PERSON's approval (plans/proposals.md): a call to one does not run the step — it is recorded as a proposal, the model gets { proposal, status: 'pending' } and goes on, and strut runs the step when the person accepts (POST /proposals/:id/decide), in code, never a model turn. The gated tool's schema gains `rationale`. The decisions reach a `session` agent as [proposal-result] lines before its next prompt.",
      ),
    secretsEnv: z
      .array(z.string())
      .default([])
      .describe(
        "secret NAMES (from the deployment's secret store) to inject as env vars into the bash tool's subprocess — the agent writes `$NAME` in commands (e.g. curl auth headers) and the shell expands it at exec time. The VALUE never enters the prompt, the model's context, or the event log: bash gets it via env only, and every tool output is masked before the model sees it. Grant narrowly (a dedicated research sub-agent), never to a drafting/producing agent. Residual risk (accepted): a prompt-injected agent can still SEND $NAME somewhere — masking stops leakage into context/logs, not egress.",
      ),
    sshKeys: z
      .array(z.string())
      .default([])
      .describe(
        "secret NAMES holding SSH private keys (Ed25519, PKCS#8 PEM — what ssh/keygen makes) that an SSH agent in strut's own process signs with (src/ssh-agent.ts): the bash tool gets SSH_AUTH_SOCK, so ssh, scp, rsync and git over ssh log in with them, and the shell never holds a key — it can USE one while the run lasts, never copy it (unlike a key in secretsEnv, which ssh could only read from a file the shell wrote). Each name is resolved at every request, so a key stored mid-turn signs at once; one that resolves to nothing, or to no key strut can load, is skipped. Not on Windows.",
      ),
    mcp: z
      .boolean()
      .default(true)
      .describe(
        "give this agent the CALLER's MCP servers as tools — the ones its run was launched with (`POST …/run { mcp }`), named `<server>_<tool>`; a run launched without any has none, whatever this says. `false` keeps an agent to its own tools (a judge, a narrow researcher), and the sub-agents and jobs it launches get none either.",
      ),
    attachments: z
      .union([
        z.boolean(),
        z.array(listedFileSchema),
      ])
      .default(true)
      .describe(
        "the files on this agent's prompt, after its text — an image or a PDF as a file the model sees, text inline, anything else by its saved path. `true`: the files the run was launched with (`POST …/run { attachments }`); a run launched without any has none. `false`: none (a judge, a second agent of the workflow). A LIST: exactly those files of the run's artifacts, each a path or `{ path, name?, mediaType? }` — what a `human` step's `attachments` hands out, so `attachments: \"{{ photo.attachments }}\"` shows the agent the files a worker sent (a step that sent none leaves no list, and `true` applies); at most 10, 5 MB an image, 15 MB together, or the step fails. A sub-agent (an agent called as a tool) never gets any.",
      ),
    model: z
      .string()
      .optional()
      .meta({
        description:
          "model id, aieo alias ('sonnet', 'argon', 'grok', 'kimi', 'glm'), or 'provider/id' ('openrouter/deepseek/deepseek-v3' — OpenRouter models as openrouter/org/model); the provider is inferred from it when `provider` is omitted",
        // The step editor offers the deployment's model catalog (GET /llm/models).
        suggest: "llm-models",
      }),
    provider: z
      .string()
      .optional()
      .describe("anthropic | openai | google | openrouter | xai | maple | numes | tokenfactory — usually omitted (inferred from `model`)"),
    maxSteps: z.number().int().positive().default(200).describe("cap on tool-loop turns before the agent must answer"),
    bashTimeoutMs: z
      .number()
      .int()
      .positive()
      .default(300_000)
      .describe(
        "cap on ONE `bash` command, in ms (default 5 minutes): at it the command's whole process group is killed and the tool reports the timeout. Raise it for a workflow whose commands run real builds or test suites.",
      ),
    cacheTtl: z
      .enum(["5m", "1h"])
      .default("5m")
      .describe(
        "anthropic prompt-cache lifetime. 1h costs 2x per cache write (vs 1.25x) but survives gaps over 5 minutes between turns — use it when a tool call can run long (a sub-agent granted via agentTools, a slow build or test run), or the session re-writes its whole context after the wait",
      ),
    reasoning: z
      .enum(["none", "minimal", "low", "medium", "high", "xhigh", "provider-default"])
      .default("medium")
      .describe(
        "how hard the model thinks before each call (the AI SDK's provider-neutral `reasoning`; anthropic maps it to `effort`). Most of a long agent's time is thinking, so this is the main lever on its latency and cost: `low` for routine research and file work, `high`/`xhigh` for hard problems. `provider-default` sends nothing (anthropic's default is high).",
      ),
    stream: z
      .boolean()
      .default(false)
      .describe(
        "emit the reply as it is written: `reply.delta` run events { path, call, text, reset? } (batched ~50 ms, kept in the run log, never sent by the events sink). Schema mode streams the `text` field of the structured answer (put it first in the schema); with no schema and no finalAnswer, the assistant text. Off: a log holds no deltas.",
      ),
    returnMessages: z
      .boolean()
      .default(false)
      .describe(
        "ALSO include the full session (`messages`) in the OUTPUT. The session is always recorded on this step's step.end event; this puts it in the data flow too, where it bloats run.json, templates and a parent agent's tool result — turn on only for a fork/sub-agent that needs the transcript as data.",
      ),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const { ToolLoopAgent, Output, tool, isStepCount, jsonSchema, streamText, parsePartialJson } = await import("ai");
    // No `cwd`: the run's artifact dir, as exec's, so files flow between the
    // run's steps by relative path and stay with the run.
    const artifacts = (ctx?.services as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
    if (!cfg.cwd && !(artifacts && ctx?.runId)) throw new Error("agent: no artifacts capability in ctx.services — set `cwd`");
    const cwd = cfg.cwd || (await artifacts!.dir(ctx!.runId));

    // Model/provider resolution via aieo (shared with mcp) through strut's
    // resolver (src/llm.ts): friendly aliases ("sonnet", "grok"), canonical
    // ids ("openrouter/moonshotai/kimi-k2.6"), provider inference, keys via
    // the secrets boundary (secret store → env), LLM gateway routing and a
    // timeout-wrapped fetch. The PROVIDER is needed now (provider-specific
    // tools below) and is keyless; the key + client are resolved LAST.
    const { computeSessionCost } = await loadAieo();
    if (cfg.session !== undefined) {
      const problem = idProblem(cfg.session);
      if (problem) throw new Error(`agent: session "${cfg.session}" ${problem}`);
      // As a tool the MODEL would be choosing the id: a read door into any
      // thread whose name it can guess.
      if (ctx?.agentTool) throw new Error("agent: a sub-agent (an agent called as a tool) cannot take a `session`");
    }
    // No model named: the deployment's default (STRUT_DEFAULT_MODEL, secret
    // store then env — what a desktop host sets to the connected model). It
    // names its own provider, so a lone `provider` is ignored with it.
    const defaultModel = cfg.model ? undefined : (await (ctx?.services as { secrets?: SecretsCapability } | undefined)?.secrets?.get("STRUT_DEFAULT_MODEL")) || undefined;
    // A system workflow runs only on the connected model: when the host
    // disconnects it (deletes STRUT_DEFAULT_MODEL), never a silent fallback.
    if (!cfg.model && !defaultModel && writerOf(ctx) === SYSTEM_WRITER) {
      throw new Error("agent: no model connected (STRUT_DEFAULT_MODEL is not set)");
    }
    const modelName = cfg.model ?? defaultModel ?? bootEnv()["STRUT_LLM_MODEL"];
    // STRUT_LLM_PROVIDER goes with STRUT_LLM_MODEL; a default model names its own provider.
    const providerHint = defaultModel ? undefined : (cfg.provider ?? bootEnv()["STRUT_LLM_PROVIDER"]);
    // A provider only the deployment's gateway has (`modelProvider`) counts:
    // resolveModel below says so when this call goes to no gateway.
    const { provider } = await modelProvider(modelName, providerHint, (ctx?.services as { secrets?: SecretsCapability } | undefined)?.secrets);

    // Anthropic-only extras: the provider-defined text
    // editor (the model is specially trained on its schema; we supply the
    // execute that performs the edit inside cwd), and EPHEMERAL PROMPT
    // CACHING at the call level (the request's top-level `cache_control`:
    // Anthropic's automatic caching moves the breakpoint to the end of the
    // conversation every step, so each step reads everything before it and
    // writes only what the last step added). `cacheTtl` picks the lifetime. Other
    // providers fall back to the generic editor tool. (Web search/fetch
    // are NOT provider-gated — see the web tools after model resolution.)
    // What one `bash` / `view` / tool-step result may be: the ceiling now,
    // the window's headroom once the model is resolved (plans/compaction.md
    // §4). Read when a tool RUNS, so the closures below see the resolved value.
    let resultCap = BASH_MAX_CHARS;
    let textEditorTool: any;
    let providerOptions: any;
    if (provider === "anthropic") {
      const { anthropic } = await import("@ai-sdk/anthropic");
      textEditorTool = anthropic.tools.textEditor_20250728({
        execute: async (input: TextEditInput) => textEdit(input, [cwd, os.tmpdir()], resultCap),
      });
      providerOptions = { anthropic: { cacheControl: { type: "ephemeral", ttl: cfg.cacheTtl } } };
    }
    // What every model call of this step sends beside the conversation — the
    // loop, the nudge, the forced answer and the summarizer alike, so they
    // share one cache (an effort change invalidates the cached messages).
    const callSettings = { ...(providerOptions ? { providerOptions } : {}), reasoning: cfg.reasoning };

    // ── secretsEnv: resolve named secrets → bash subprocess env ────────────
    // Values are fetched here (in code, via the secrets capability) and go two
    // places ONLY: the bash child env, and the mask list. Never the prompt.
    const secretEnv: Record<string, string> = {};
    const missingSecretNames: string[] = [];
    if (cfg.secretsEnv.length) {
      const secrets = (ctx?.services as { secrets?: { get(name: string): Promise<string | undefined> } } | undefined)
        ?.secrets;
      if (!secrets || typeof secrets.get !== "function") {
        throw new Error("agent: secretsEnv requires the secrets capability (ctx.services.secrets)");
      }
      for (const name of cfg.secretsEnv) {
        const v = await secrets.get(name);
        if (v) secretEnv[name] = v;
        else missingSecretNames.push(name);
      }
    }
    // Very short values would mask common substrings all over the output;
    // real credentials are long. (A <6-char "secret" is not protectable anyway.)
    const secretValues = Object.values(secretEnv).filter((v) => v.length >= 6);
    // Tell the model what's available — by NAME only — in the bash tool's own
    // description (not the prompt: descriptions travel with the tool).
    const secretsNote = cfg.secretsEnv.length
      ? " Credential env vars available in this shell (values injected at exec time and masked in all output — write $NAME, never expect to see the value): " +
        (Object.keys(secretEnv).join(", ") || "none") +
        "." +
        (missingSecretNames.length
          ? ` Requested but NOT in the secret store (the $VAR will be empty — degrade gracefully and report it): ${missingSecretNames.join(", ")}.`
          : "")
      : "";

    // ── sshKeys: an SSH agent in this process; bash gets its socket ────────
    // The keys stay here (src/ssh-agent.ts), read from the secrets at every
    // request, so the note below says the same thing every turn whether a
    // key is stored yet or not: the bash tool's description is part of the
    // cached prefix.
    const bashEnv: Record<string, string> = { ...secretEnv };
    let sshNote = "";
    if (cfg.sshKeys.length && process.platform !== "win32") {
      const secrets = (ctx?.services as { secrets?: SecretsCapability } | undefined)?.secrets;
      if (!secrets) throw new Error("agent: sshKeys requires the secrets capability (ctx.services.secrets)");
      const sshAgent = await serveSshAgent(async () =>
        (await Promise.all(cfg.sshKeys.map((name: string) => secrets.get(name)))).filter((v): v is string => !!v),
      );
      ctx?.onRunEnd?.(() => sshAgent.close());
      bashEnv["SSH_AUTH_SOCK"] = sshAgent.socket;
      sshNote =
        " An SSH agent holds this shell's keys (SSH_AUTH_SOCK is set): ssh, scp, rsync and git over ssh log in with them, and `ssh-add -L` prints their public halves — nothing when no key is stored yet. The private keys never reach the shell. A host it has not met needs `-o StrictHostKeyChecking=accept-new`.";
    }

    // What a `bash` command leaves running in its process group once it has
    // returned — a dev server started in the background, a browser behind
    // `| tail` — is ended with the run (shell.ts `killGroups`), never left to
    // the container: on swarm38 (2026-10-01) the headless Chromes job runs
    // had left behind held gigabytes.
    const leftovers = new Set<Leftover>();
    ctx?.onRunEnd?.(() => killGroups(leftovers));
    // Every program the tools below start goes the run's way
    // (`ctx.startProgram`, src/shell.ts): a child of this process unless the
    // run says otherwise.
    const start = ctx?.startProgram ?? startLocal;

    // What the model is told a `bash` command may take (the tool result names
    // the real number when one is killed).
    const bashBudget =
      cfg.bashTimeoutMs >= 60_000
        ? `${Math.round(cfg.bashTimeoutMs / 60_000)} minute${Math.round(cfg.bashTimeoutMs / 60_000) === 1 ? "" : "s"}`
        : cfg.bashTimeoutMs >= 1000
          ? `${Math.round(cfg.bashTimeoutMs / 1000)} seconds`
          : `${cfg.bashTimeoutMs} ms`;

    // Built-in tools (operate on cwd). `inputSchema` cast to any to stop the
    // SDK's tool() from deeply inferring the zod type (TS2589 in strict builds).
    const allTools: Record<string, any> = {
      repo_overview: tool({
        description:
          "Get a high-level map of the codebase under the working dir (tracked files across any sub-repos). Use it to understand the layout and find where functionality lives.",
        inputSchema: z.object({}) as any,
        execute: async () => {
          try {
            return await getRepoMap(cwd, start);
          } catch {
            return "Could not retrieve repository map";
          }
        },
      }),
      fulltext_search: tool({
        description:
          'Search the codebase for a term (e.g. "process.env."). Returns files with the term, occurrence counts, and line numbers. Use it to find env vars, integrations, and how central a symbol is.',
        inputSchema: z.object({ query: z.string().describe("The term to search for") }) as any,
        execute: async ({ query }: { query: string }) => {
          try {
            return await fulltextSearch(query, cwd, start);
          } catch (e) {
            return `Search failed: ${e}`;
          }
        },
      }),
      bash: tool({
        description:
          `Execute a bash command inside the working dir. Use for listing dirs, reading files (cat/head), inspecting manifests/lockfiles/docker files, running installs/builds, and anything the other tools don't cover. One command may run for ${bashBudget}: at that point its whole process group is killed and the tool reports the timeout. So a program that never exits (a dev server), or a pipeline whose helper processes keep the pipe open (a browser behind \`| tail\`), is started in the background with its output redirected to a file, then polled.` +
          secretsNote +
          sshNote,
        inputSchema: z.object({ command: z.string().describe("The bash command to execute") }) as any,
        execute: async ({ command }: { command: string }) => {
          if (!existsSync(cwd)) return "Working directory does not exist";
          // One command is one unit of run control (RUN_CONTROL_SPEC §4): watch
          // the run's state while it runs and kill the PROCESS GROUP the moment
          // the run starts cancelling — the exec step's treatment — so a cancel
          // never waits out a hung browser or build. The loop's next
          // prepareStep checkpoint then raises the canonical CancelledError.
          // Pause is left alone (in-flight leaves finish).
          const ac = new AbortController();
          const control = ctx?.control;
          const watch = control
            ? setInterval(() => {
                if (control.state === "cancelling") ac.abort();
              }, 200)
            : undefined;
          let res: ProcessResult;
          try {
            res = await runShellProcess(
              command,
              {
                cwd,
                timeoutMs: cfg.bashTimeoutMs,
                maxOutputChars: resultCap,
                env: bashEnv,
                signal: ac.signal,
                onLeftover: (left) => void leftovers.add(left),
              },
              start,
            );
          } catch (e) {
            return `Command execution failed: ${e}`;
          } finally {
            if (watch) clearInterval(watch);
          }
          return bashResult(res, cfg.bashTimeoutMs, ac.signal.aborted);
        },
      }),
    };
    // file_summary is the stakgraph AST CLI — only offer it when stakgraph is on
    // PATH; otherwise the agent reads files via `bash` (cat/head).
    if (isOnPath("stakgraph")) {
      allTools.file_summary = tool({
        description:
          "Get a STRUCTURAL summary of a file (relative to the working dir): for code, its imports + every function/class signature with line ranges + call edges; for config/data files, the content. Backed by the stakgraph AST parser — prefer it over cat for understanding code files.",
        inputSchema: z.object({
          file_path: z.string().describe("Path to the file, relative to the working dir"),
        }) as any,
        execute: async ({ file_path }: { file_path: string }) => {
          try {
            return await stakgraphSummary(file_path, cwd, start);
          } catch {
            return "Bad file path";
          }
        },
      });
    }
    // File editing (str_replace_based_edit_tool): view/create/str_replace/insert,
    // sandboxed to cwd. For anthropic use the provider-defined tool (the
    // model is specially trained on it); other providers get an identical generic
    // tool. The key MUST be `str_replace_based_edit_tool` for the anthropic case.
    allTools.str_replace_based_edit_tool = textEditorTool
      ? textEditorTool
      : tool({
          description:
            "View and edit text files (sandboxed to the working dir). Commands: " +
            '`view` (path, optional view_range [start,end]), `create` (path, file_text), ' +
            "`str_replace` (path, old_str must match EXACTLY once, new_str), " +
            "`insert` (path, insert_line — 0 = top of file, insert_text).",
          inputSchema: z.object({
            command: z.enum(["view", "create", "str_replace", "insert"]),
            path: z.string(),
            file_text: z.string().optional(),
            insert_line: z.number().int().optional(),
            new_str: z.string().optional(),
            insert_text: z.string().optional(),
            old_str: z.string().optional(),
            view_range: z.array(z.number().int()).optional(),
          }) as any,
          execute: async (input: TextEditInput) => textEdit(input, [cwd, os.tmpdir()], resultCap),
        });

    // Apply toolFilter (empty = all). Unknown names are ignored.
    const filter = cfg.toolFilter ?? [];
    const tools: Record<string, any> = {};
    for (const [name, t] of Object.entries(allTools)) {
      if (!filter.length || filter.includes(name)) tools[name] = t;
    }
    // The working directory belongs to the built-ins above: they are what
    // read and write it. An agent with none of them (`toolFilter: ['none']`)
    // is told nothing about it. Told "Working directory (…) is empty." with
    // no way to act on it, a model answers that line instead of the message
    // (swarm38's voice orchestrator on Haiku, 2026-11-04).
    const filesInReach = Object.keys(tools).length > 0;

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
    // The gate (plans/proposals.md §1): `approve` names types among the
    // grants; one that is not granted has nothing to gate (a warning).
    // `mcp/<server>/<tool>` entries name a registered MCP server's tools
    // (src/mcp-registry.ts), connected below; the rest are registry steps.
    const isMcp = (t: string) => t.startsWith(MCP_GRANT_PREFIX);
    const stepGrants = cfg.agentTools.filter((t) => !isMcp(t));
    const mcpGrants = cfg.agentTools.filter(isMcp);
    const mcpApprove = cfg.approve.filter(isMcp);
    const approve = new Set<string>();
    if (cfg.approve.some((t) => !isMcp(t)) && ctx?.registry) {
      const granted = new Set(expandAgentTools(stepGrants, ctx.registry, ctx.package));
      for (const t of expandAgentTools(cfg.approve.filter((t) => !isMcp(t)), ctx.registry, ctx.package)) {
        if (granted.has(t)) approve.add(t);
        else console.warn(`[agent] approve: "${t}" is not in agentTools — nothing to gate`);
      }
      if (approve.size && !proposalsOf(ctx.services) && !ctx.app) {
        throw new Error("agent: `approve` needs strut's proposals (ctx.services.proposals); the standard strut server provides them.");
      }
    }
    // A run an APP launched holds no gated tool: nothing shows its proposals
    // to the person — the hosts draw the ones their own turns made — and a
    // page, code a model wrote, must not decide them. They are left out. A
    // FIRST-PARTY page's run keeps them (plans/jamie-app.md §3): strut's own
    // app shows the cards, and its viewer decides them (proposal/decide).
    const appGated = !!ctx?.app && !isFirstParty(ctx.app) && approve.size > 0;
    // Every tool call's context says what this agent asks before running,
    // with what its parent agent asks (a sub-agent runs on its parent's tool
    // context): `meta/run-step` refuses those types, or a gated tool would
    // run through it with no card. Under an app too, where they are left out.
    if (toolCtx && approve.size) toolCtx.gated = new Set([...(toolCtx.gated ?? []), ...approve]);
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
    let stoppedBy: string | undefined;
    for (const [name, t] of Object.entries(registryTools) as [string, any][]) {
      const run = t.execute;
      t.execute = async (input: unknown, opts: unknown) => {
        const out = await run(input, opts);
        if (stopOf(out)) stoppedBy ??= name;
        return out;
      };
      const own = t.toModelOutput;
      t.toModelOutput = async (o: unknown) => capToolOutput(await own(o), resultCap);
    }
    Object.assign(tools, registryTools);

    // Output mode: schema (structured) vs finalAnswer (free text) vs plain
    // text. The first two end on the SAME terminal tool — see the header for
    // why the schema is the tool's input and never an output grammar.
    const useSchema = cfg.schema != null;
    if (useSchema && cfg.finalAnswer) {
      throw new Error("agent: set EITHER `schema` (structured output) OR `finalAnswer` (terminal tool), not both.");
    }
    const terminal = useSchema || !!cfg.finalAnswer;
    /** The output contract, restated by every nudge. */
    const contract: string = useSchema ? SCHEMA_ANSWER_CONTRACT : (cfg.finalAnswer ?? "");
    if (terminal) {
      tools.final_answer = useSchema
        ? tool({
            description: SCHEMA_ANSWER_CONTRACT,
            inputSchema: jsonSchema(cfg.schema) as any,
            execute: async (input: unknown) => {
              const missing = missingRequired(cfg.schema, input);
              if (missing.length) {
                throw new Error(`final_answer refused: missing required field(s): ${missing.join(", ")}. Call it again with EVERY required field.`);
              }
              return input;
            },
          })
        : tool({
            description: cfg.finalAnswer,
            inputSchema: z.object({ answer: z.string() }) as any,
            execute: async ({ answer }: { answer: string }) => answer,
          });
    }

    // Mask secret values out of EVERY tool result — must wrap INSIDE the emit
    // wrapper (i.e. be applied first) so run events also only ever see masked
    // output. Covers indirect paths too: bash writes a secret to a file, the
    // editor tool views it — still masked.
    wrapToolsWithMask(tools, secretValues);

    // Emit a nested run event per tool call (built-ins + agentTools) so every
    // iteration is visible in the UI events panel / run drill-down. No-op when
    // run outside the runner (no ctx). Must come AFTER final_answer is added so
    // it's uniformly considered (and skipped). One counter for the step: the
    // web tools below and a compaction's event share it, so `NNN` stays in order.
    const calls = { n: 0 };
    wrapToolsWithEmit(tools, ctx, calls);

    /** The terminal condition: the newest step EXECUTED final_answer and
     *  refused none (`finalAnswerOf`). (The SDK's `hasToolCall` would also
     *  stop on a call the tool refused.) */
    const finalAnswered = ({ steps }: { steps: any[] }) => finalAnswerOf(steps.slice(-1)) !== undefined;

    // Resolved LAST (after all config validation): the key lookup throws when
    // no key is configured — a config error should surface before a
    // missing-key error. `maxOutputTokens` is a provider-derived infra
    // constant (see pricing.ts) — NOT step config: a workflow author never
    // picks this, and the SDK's 4096 default truncates large tool calls
    // mid-JSON.
    const resolved = await resolveModel({
      model: modelName,
      provider: providerHint,
      secrets: (ctx?.services as { secrets?: SecretsCapability } | undefined)?.secrets,
      // Where to send the call and how to attribute it (plans/mothership-cost-control.md §1).
      ...stepAuth(ctx, cfg.session),
    });
    const model: any = resolved.model;
    const maxOutputTokens = resolved.maxOutputTokens;
    // Compaction (plans/compaction.md): the mark, and the result cap that
    // keeps one step's results inside the room above it.
    const compactAt = compactAtFromEnv();
    resultCap = resultCapChars(BASH_MAX_CHARS, resolved.contextLimit, compactAt);
    // Dollar cost: per model call, what the provider reported (Numes,
    // OpenRouter, Token Factory), else the call's tokens at the model's own price (the model
    // catalog, once loaded — aieo's loadModelCatalog) or its provider's rate.
    const costOf = (u: TokenUsage) => computeSessionCost(resolved.provider, usageForCost(u), resolved.modelId);
    const stepCost = (s: any) => reportedCost(s?.usage, s?.providerMetadata) ?? costOf(usageFromResult(s?.usage, s?.providerMetadata));
    const stepsCost = (steps: any[] | undefined) => (steps ?? []).reduce((sum: number, s: any) => sum + stepCost(s), 0);

    // A session is held from here to the commit (or the failure): one turn at
    // a time per thread. Its system prompt is the first turn's, replayed
    // verbatim — with its messages it heads every request, and the prompt
    // cache (and thinking blocks bound to the prefix) need it byte for byte.
    const session = cfg.session ? await openSession(cfg.session, ctx, resolved, compactAt) : undefined;
    // The files the thread's earlier turns carried are in its history, so its
    // tools may hand them on (job/start): after this run's own, newest first.
    const earlierFiles = session ? threadAttachments(session.turns) : [];
    if (toolCtx && earlierFiles.length) toolCtx.attachments = [...(toolCtx.attachments ?? []), ...earlierFiles];
    if (toolCtx && session) toolCtx.agentTurn = { session: session.id, turn: session.turns.length };
    const system = session?.system ?? cfg.system;
    // What the requests send: the same text, with its own cache breakpoint.
    const instructions = cachedSystem(system, providerOptions) as any;
    if (session?.system != null && session.system !== cfg.system) {
      console.warn(`[agent] session "${session.id}" keeps its first turn's system prompt; this step's \`system\` is ignored.`);
    }
    // A SCRIPTED turn (`reply`): no model call. The thread gets what a
    // model's final_answer would have left in it — the prompt, the call, its
    // result — under the system prompt and the route the next turn resolves
    // too, so that turn replays it like any other.
    if (cfg.reply !== undefined) {
      try {
        if (!useSchema) throw new Error("agent: `reply` scripts a structured answer, so it needs `schema`");
        const missing = missingRequired(cfg.schema, cfg.reply);
        if (missing.length) throw new Error(`agent: \`reply\` is missing required field(s): ${missing.join(", ")}`);
        const id = "toolu_reply";
        const turn = [
          { role: "system", content: system },
          { role: "user", content: cfg.prompt },
          { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "final_answer", input: cfg.reply }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "final_answer", output: { type: "json", value: cfg.reply } }] },
        ];
        const usage = emptyUsage();
        let out: Record<string, unknown> = { result: JSON.stringify(cfg.reply), object: cfg.reply, steps: 0, usage, cost: 0 };
        if (session) {
          const line = await session.commit({
            system,
            messages: turn.slice(1),
            record: {
              workflow: ctx ? workflowOf(ctx) : "",
              runId: ctx?.runId ?? "",
              path: ctx?.path ?? "",
              ...(ctx?.actor ? { actor: ctx.actor } : {}),
              ...(ctx?.principal ? { principal: ctx.principal } : {}),
              ...(ctx?.job ? { job: ctx.job } : {}),
              ...(ctx?.wake ? { wake: true as const } : {}),
              ...(turnTags(cfg.tags) ? { tags: turnTags(cfg.tags) } : {}),
              provider: resolved.provider,
              model: resolved.name,
              routed: resolved.routed,
              usage,
              cost: 0,
            },
          });
          out = { ...out, session: { id: session.id, turn: line.turn, offset: line.offset } };
        }
        return withUsage(withMessages(out, turn), { modelCalls: 0, usage, cost: 0 });
      } finally {
        session?.release();
      }
    }
    let closeMcp: (() => Promise<void>) | undefined;
    // What the loop spent, banked step by step (below): out here so a turn
    // that FAILS still reports it — the error carries it (`withUsage`) and
    // the runner puts it on the `step.error`, so the run's totals, and the
    // budget of its job, count the calls made before a gateway or a
    // provider stopped it.
    const bankedSteps: any[] = [];
    let bankedUsage = emptyUsage();
    let bankedCost = 0;
    try {
      // Web tools — web_search + web_fetch on EVERY provider (aieo: native on
      // anthropic; Exa search + guarded HTTP fetch elsewhere — and everywhere
      // when the call is routed through a gateway, see createWebTools). Built
      // here, not with the other built-ins, because the native ones need the
      // resolved key. Subject to toolFilter like any built-in, and the shims
      // get the same mask + emit wrapping so their calls show up as run events
      // (the native ones have no execute and are skipped by both wrappers).
      const web = await createWebTools({
        provider: resolved.provider,
        apiKey: resolved.apiKey,
        secrets: (ctx?.services as { secrets?: SecretsCapability } | undefined)?.secrets,
        searchMaxUses: 3,
        routed: resolved.routed,
      });
      const webTools: Record<string, any> = {};
      for (const [name, t] of Object.entries(web.tools)) {
        if (!filter.length || filter.includes(name)) webTools[name] = t;
      }
      wrapToolsWithMask(webTools, secretValues);
      wrapToolsWithEmit(webTools, ctx, calls);
      Object.assign(tools, webTools);
      // The caller's MCP servers (`ctx.mcp`, src/mcp-servers.ts): one client
      // each for this step, their tools after everything else and in name
      // order, masked of the credentials, a run event per call like any tool.
      // Not subject to toolFilter: the caller granted them.
      if (cfg.mcp && ctx?.mcp?.length) {
        const mcp = await connectMcpTools(ctx.mcp, {
          tool,
          jsonSchema,
          toModelOutput: registryToolModelOutput,
          taken: Object.keys(tools),
          maxChars: () => resultCap,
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
          taken: Object.keys(tools),
          maxChars: () => resultCap,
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
      // Every tool is in now: on a job's turn, the checklist the person sees
      // (trackChecklist) — its notes go in below, after the message and when
      // the agent has gone quiet.
      const checklist = trackChecklist(tools, ctx);
      // Steps that completed BEFORE a mid-stream failure are unreachable through
      // the stream's result promises — `steps`, `responseMessages`, `usage` and
      // `text` all reject with the stream error — so the only way to keep that
      // work is to bank each step as it finishes. Cumulative across resume
      // attempts, which is exactly what a continuation needs to replay.
      const bankedMessages: any[] = [];
      // The context after the latest model call: what it read plus what it wrote.
      let contextUsed = 0;
      // Shared by the main loop and the premature-stop nudge continuation.
      const onStepEnd = (sf: any) => {
        bankedSteps.push(sf);
        // Per-step in v7 (v6 made these cumulative, so banking them duplicated history).
        bankedMessages.push(...((sf.response?.messages ?? []) as any[]));
        const stepUsage = usageFromResult(sf.usage, sf.providerMetadata);
        bankedUsage = addUsage(bankedUsage, stepUsage);
        bankedCost += stepCost(sf);
        contextUsed = stepUsage.inputTokens + stepUsage.cacheReadTokens + stepUsage.cacheWriteTokens + stepUsage.outputTokens;
        // A length finish means the generation was TRUNCATED at the output
        // cap — a cut-off tool call never executes, so the loop dies with no
        // error. Make the cause loud instead of silent.
        if (sf.finishReason === "length") {
          console.warn(
            `[agent] TRUNCATED: generation hit maxOutputTokens=${maxOutputTokens} (finish=length, out:${sf.usage?.outputTokens ?? "?"}). A cut-off tool call never executed. Raise STRUT_MAX_OUTPUT_TOKENS or split the write.`,
          );
        }
        if (!Array.isArray(sf.content)) return;
        for (const c of sf.content) {
          if (c.type === "tool-call" && c.toolName !== "final_answer") {
            console.log("[agent] TOOL CALL:", c.toolName, ":", JSON.stringify(c.input));
          }
        }
      };
      // Cooperative boundary BETWEEN tool calls (RUN_CONTROL_SPEC §4) — the
      // single highest-value checkpoint in long agent sessions: a pause parks
      // before the next LLM call starts (the in-flight one finishes and is
      // journaled); a cancel stops the session here. `ctx.control` is the
      // runner's unit-scoped view, so a parked agent counts as quiesced.
      const prepareStep = async ({ steps: soFar }: { steps: any[] }) => {
        await ctx?.control?.checkpoint();
        // The no-op loop guard (NOOP_LOOP_STREAK): the model is marking time.
        if (identicalTailCalls(soFar) >= NOOP_LOOP_STREAK) {
          const call = soFar.at(-1)?.content?.find((c: any) => c.type === "tool-call");
          const only = terminal ? ["final_answer"] : [];
          console.warn(
            `[agent] ${NOOP_LOOP_STREAK} identical tool calls in a row (${call?.toolName} ${JSON.stringify(call?.input ?? null).slice(0, 120)}); ` +
              `this step offers ${only.length ? "only final_answer" : "no tools"}.`,
          );
          return { activeTools: only };
        }
        return undefined;
      };
      /** Past the mark (plans/compaction.md §3): the loop stops after this
       *  step — its tool results are in — and the main loop compacts before
       *  going on. The SDK asks only after a step that called tools, so a
       *  compaction never falls inside a tool round. */
      const overMarkStop = () => overMark({ used: contextUsed, limit: resolved.contextLimit }, compactAt);
      const toolStopped = () => stoppedBy !== undefined;
      /** A checklist reminder is due: the loop stops after this step — its
       *  tool results are in — and the main loop adds the note. */
      const checklistStop = () => checklist?.due() ?? false;
      const stopConditions = (budget: number) => [...(terminal ? [finalAnswered] : []), isStepCount(budget), overMarkStop, toolStopped, checklistStop];
      /** One tool-loop runner over this step's tools, with `budget` steps left. */
      const makeRunner = (budget: number) =>
        new ToolLoopAgent({
          model,
          instructions,
          tools,
          maxOutputTokens,
          stopWhen: stopConditions(budget),
          ...callSettings,
          prepareStep,
          onStepEnd,
        });

      // What the thread has not been told (plans/proposals.md §5): the
      // decisions on its proposals, one line each before the prompt, in
      // code — never a turn of their own. Stamped told once the turn commits.
      const toTell = session ? await proposalsOf(ctx?.services)?.unreported(session.id).catch(() => []) ?? [] : [];
      const told = proposalResultLines(toTell);
      const preamble = [filesInReach ? buildPreamble(cwd) : "", ...told].filter(Boolean).join("\n");
      const startTime = Date.now();
      // STREAM, don't generate: a long drafting turn (multi-minute, many
      // thousands of output tokens) produces zero bytes on a non-streaming
      // connection until it completes, and intermediaries sever it as idle —
      // seen live as "other side closed" at ~3min, killing whole runs.
      // Streaming keeps bytes flowing; we drain the stream and then await the
      // aggregate fields, which have the same shapes generate() returned.
      const basePrompt = preamble ? `${preamble}\n\n${cfg.prompt}` : cfg.prompt;
      // The files the run was launched with, after the prompt's text — the
      // parts the builder chat makes of a message's attachments. A
      // sub-agent's prompt is its caller's words: the files stay with the
      // caller.
      // Or the files the step lists (plans/human-steps.md §5.6.4): a
      // worker's photo from a `human` step, any file of the run.
      const listed = Array.isArray(cfg.attachments) && !ctx?.agentTool ? await listedParts(ctx, cfg.attachments) : undefined;
      const files = listed ? listed.parts : cfg.attachments === true && !ctx?.agentTool && ctx?.attachments?.length ? await attachedParts(ctx) : [];
      const task = { role: "user" as const, content: files.length ? [{ type: "text", text: basePrompt }, ...files] : basePrompt };
      // The REQUEST and the RECORD (plans/compaction.md §3). This turn's
      // record is `lead` (a compaction at open, if any), the task, then
      // `bankedMessages`: everything generated, plus the user turns the
      // continuations below insert — a stream-error nudge, a compaction, a
      // final-answer nudge. The request is the thread (from its last
      // boundary) plus that record — until a compaction: from then on it
      // begins at the compaction message, and nothing before it is sent
      // again. The record keeps everything.
      let prior = session ? (session.messages as any[]).slice(session.replayFrom) : [];
      const lead: any[] = [];
      let compactedAt: number | undefined;
      const conversation = (): any[] =>
        compactedAt === undefined ? [...prior, ...lead, task, ...bankedMessages] : bankedMessages.slice(compactedAt);
      /** Where the thread's next turn starts replaying, when this turn moved it. */
      const replayFrom = (): number | undefined => {
        if (!session) return undefined;
        const offset = session.messages.length;
        if (compactedAt !== undefined) return offset + lead.length + 1 + compactedAt;
        return lead.length ? offset : undefined;
      };
      let compactions = 0;

      /** Fold the conversation into the model's own summary and put the
       *  boundary in: at open the thread is summarized and the summary leads
       *  this turn; between steps the whole request so far is, and the request
       *  begins at the summary from then on. The summarizer runs under the
       *  loop's own system, tools and provider options — the prefix the
       *  thinking blocks are bound to, and the cache's. A summarizer that
       *  fails is a warning: the loop goes on uncompacted and tries again at
       *  the next boundary. One nested event, like a tool call. */
      const compact = async (where: "open" | "step", tokens: number): Promise<boolean> => {
        const before = where === "open" ? prior : conversation();
        const emit = ctx?.emit as unknown as ((e: Record<string, unknown>) => Promise<void>) | undefined;
        const path = ctx?.path && emit ? `${ctx.path}/${String(++calls.n).padStart(3, "0")}-compaction` : undefined;
        const startedAt = Date.now();
        if (path) await emit!({ type: "step.start", path, stepType: "compaction", input: { at: where, messages: before.length, tokens } });
        try {
          const got = await summarize({ streamText, model, system: instructions, tools, ...callSettings, messages: before, retain: cfg.retain ?? AGENT_RETAIN });
          bankedUsage = addUsage(bankedUsage, got.usage);
          bankedCost += costOf(got.usage);
          if (got.summary === undefined) throw new Error(`the summary ended with finishReason "${got.finishReason}"`);
          const text = compactionMessage(got.summary, { messages: before.length, tokens });
          const message = { role: "user" as const, content: preamble ? `${text}\n\n${preamble}` : text };
          if (where === "open") {
            lead.push(message);
            prior = [];
          } else {
            bankedMessages.push(message);
            compactedAt = bankedMessages.length - 1;
          }
          compactions++;
          console.log(`[agent] compacted ${before.length} messages (~${tokens} tokens) at ${where}; the request now begins at the summary.`);
          if (path) await emit!({ type: "step.end", path, stepType: "compaction", output: summarizeForEvent(got.summary), durationMs: Date.now() - startedAt });
          return true;
        } catch (e) {
          if (isCancelledError(e)) throw e;
          const message = e instanceof Error ? e.message : String(e);
          console.warn(`[agent] compaction at ${where} failed (${message}); continuing uncompacted.`);
          if (path) await emit!({ type: "step.error", path, stepType: "compaction", error: { message } });
          return false;
        }
      };
      /** The model is mid-task: its last step called tools (the results are
       *  in) and gave no final answer. */
      const midTask = (step: any): boolean =>
        !!step &&
        Array.isArray(step.content) &&
        step.content.some((c: any) => c.type === "tool-call" && c.toolName !== "final_answer" && !c.providerExecuted) &&
        finalAnswerOf([step]) === undefined;

      // A thread the last turn left over the mark is summarized before this
      // turn's first call, and the next turn replays from that summary. (With
      // compaction off, `openSession` refused it: `session_full:`.)
      const lastTurn = session?.turns[session.turns.length - 1];
      if (session && lastTurn?.context && overMark({ used: lastTurn.context.used, limit: resolved.contextLimit }, compactAt)) {
        await compact("open", lastTurn.context.used);
      }

      // Streaming keeps the socket alive but cannot make it immortal: the body
      // can still die mid-flight, and when it does the SDK's result promises all
      // reject, so an unguarded read throws away every tool call the session
      // already made. Resume instead — replay the banked conversation and let the
      // model carry on. Only connection faults qualify; see isTransientStreamError.
      const replyTap =
        cfg.stream && ctx?.path
          ? createReplyTap({
              emit: ctx.emit as unknown as (e: Record<string, unknown>) => Promise<void>,
              path: ctx.path,
              mode: useSchema ? "schema" : cfg.finalAnswer ? "none" : "text",
              parsePartialJson: parsePartialJson as any,
            })
          : undefined;
      let streamErrorContinuations = 0;
      let res!: { text: any };
      // The checklist's first note (trackChecklist): right after the turn's
      // message, the last thing the model reads before it starts.
      if (checklist) bankedMessages.push({ role: "user", content: checklist.first });
      for (;;) {
        // Budget already spent by banked steps must not be handed out again.
        const remaining = Math.max(1, cfg.maxSteps - bankedSteps.length);
        const attempt = await makeRunner(remaining).stream({ messages: conversation() as any });
        const failure = await streamFailure(attempt, replyTap);
        if (failure !== undefined) {
          // A stop tool already ran in the severed step: never resume into
          // the tool loop (it would ask again) — the answer turn follows.
          if (stoppedBy && isTransientStreamError(failure)) {
            console.warn(`[agent] stream severed after the \`${stoppedBy}\` tool ended the turn; not resuming.`);
            res = { text: "" };
            break;
          }
          if (
            !isTransientStreamError(failure) ||
            streamErrorContinuations >= MAX_STREAM_ERROR_CONTINUATIONS ||
            bankedSteps.length >= cfg.maxSteps
          ) {
            throw streamError(failure, bankedSteps.length);
          }
          streamErrorContinuations++;
          // v7 wraps the socket fault ("Failed to process successful response");
          // the root cause is the useful part of the log line.
          let rootCause: any = failure;
          while (rootCause?.cause) rootCause = rootCause.cause;
          console.warn(
            `[agent] stream severed after ${bankedSteps.length} banked step(s) (${
              (failure as Error).message
            }${rootCause !== failure ? `: ${rootCause?.message ?? rootCause}` : ""}); resuming ${streamErrorContinuations}/${MAX_STREAM_ERROR_CONTINUATIONS}.`,
          );
          // The model cannot see where the cut fell: tell it, on the record.
          bankedMessages.push({ role: "user", content: STREAM_ERROR_NUDGE });
          continue;
        }
        // The stream ended on its own terms. Past the mark with the model
        // mid-task and budget left, the stop was ours (`overMarkStop`): fold
        // the conversation into a summary and go on from it. A summarizer
        // that failed leaves the loop uncompacted for one more step, after
        // which it is tried again here.
        // A checklist reminder the stop was for goes after the step's tool
        // results (and after a summary, so the request keeps it).
        if (!stoppedBy && midTask(bankedSteps.at(-1)) && bankedSteps.length < cfg.maxSteps) {
          const compacting = overMarkStop();
          if (compacting) await compact("step", contextUsed);
          const note = checklist?.take();
          if (note) bankedMessages.push({ role: "user", content: note });
          if (compacting || note) continue;
        }
        res = { text: await attempt.text };
        break;
      }

      // The continuations below (nudge, forced final answer) are SALVAGE: one
      // that fails is given up and the next fallback takes over. Not so for a
      // request the provider refused, or a cancel — the conversation is what
      // was refused and the next fallback would send it again, and a cancelled
      // run asks nothing more. Those fail the step, as in the main loop.
      const drain = async (continuation: Parameters<typeof streamFailure>[0]) => {
        const failure = await streamFailure(continuation, replyTap);
        if (failure === undefined) return;
        throw isTransientStreamError(failure) ? failure : streamError(failure, bankedSteps.length);
      };
      const giveUp = (what: string, e: unknown) => {
        if (e instanceof AgentStreamError || isCancelledError(e)) throw e;
        console.warn(`[agent] ${what} failed:`, (e as Error).message);
      };

      // The banked record spans every attempt and continuation — a resume, a
      // compaction — where the last attempt knows only its own segment.
      const steps = bankedSteps;
      // Total LLM turns across the whole session — the nudge continuation
      // (finalAnswer mode, below) folds its turns in.
      let stepsUsed = steps.length;
      // The generated turns so far; the nudge / forced continuations below
      // append theirs (and the user turns that drove them), so `messages` is the
      // whole conversation after the task prompt.
      const messages = bankedMessages;
      /** The step's output with the whole session recorded on its `step.end`
       *  (`withMessages` — the runner lifts it; templates, a parent agent's tool
       *  result and run.json never see it) and, only on request, in the output.
       *  In a thread, what is recorded is THIS TURN (the system prompt, the
       *  task, what was generated): the turn is committed to the session
       *  store, which holds the rest, and the output says where it sits. */
      const finish = async (out: Record<string, unknown>) => {
        const turn = [{ role: "system", content: system }, ...lead, task, ...messages];
        if (compactions) out = { ...out, compactions };
        if (stoppedBy) out = { ...out, stopped: { tool: stoppedBy } };
        if (session) {
          const from = replayFrom();
          const line = await session.commit({
            system,
            messages: turn.slice(1),
            record: {
              workflow: ctx ? workflowOf(ctx) : "",
              runId: ctx?.runId ?? "",
              path: ctx?.path ?? "",
              ...(ctx?.actor ? { actor: ctx.actor } : {}),
              ...(ctx?.principal ? { principal: ctx.principal } : {}),
              ...(ctx?.job ? { job: ctx.job } : {}),
              ...(files.length ? { attachments: listed ? listed.files : ctx!.attachments } : {}),
              ...(ctx?.wake ? { wake: true as const } : {}),
              ...(turnTags(cfg.tags) ? { tags: turnTags(cfg.tags) } : {}),
              provider: resolved.provider,
              model: resolved.name,
              routed: resolved.routed,
              usage: out["usage"],
              cost: out["cost"] as number,
              ...(contextUsed ? { context: { used: contextUsed, limit: resolved.contextLimit } } : {}),
              ...(from !== undefined ? { replayFrom: from } : {}),
            },
          });
          // `keptSystem`: the thread ran on its first turn's prompt and this
          // step was handed another. What a step rendered into THIS turn's
          // `system` the model never read, so the run does not observe those
          // pages (`subjectsOfRun`, src/verify.ts).
          out = { ...out, session: { id: session.id, turn: line.turn, offset: line.offset, ...(session.system != null && session.system !== cfg.system ? { keptSystem: true as const } : {}) } };
          if (toTell.length) await proposalsOf(ctx?.services)?.markReported(toTell.map((p) => p.id)).catch(() => {});
        }
        const spent = { modelCalls: out["steps"] as number, usage: out["usage"] as TokenUsage, cost: out["cost"] as number };
        return withUsage(withMessages(cfg.returnMessages ? { ...out, messages: turn } : out, turn), spent);
      };

      // Token usage + cost across the WHOLE agent loop: the per-step sum banked
      // by onStepEnd, across resume attempts (per step, because only a step's
      // usage keeps the provider's raw counts — pricing.ts). `provider` drives
      // the rate table. Mutable so a forced final-answer turn (below) can be folded in.
      let usage = bankedUsage;
      let cost = bankedCost;
      console.log(
        `[agent] tokens in:${usage.inputTokens} cacheRead:${usage.cacheReadTokens} cacheWrite:${usage.cacheWriteTokens} out:${usage.outputTokens} → $${cost.toFixed(4)}`,
      );

      // The last text the model wrote: the plain-text result, and the
      // last-resort fallback for a finalAnswer loop that never answered.
      let lastText = "";
      const noteText = (fromSteps: any[]) => {
        for (const step of fromSteps) {
          for (const item of step.content ?? []) {
            if (item.type === "text" && item.text?.trim()) lastText = item.text.trim();
          }
        }
      };
      noteText(steps);

      /** One more request of the SAME conversation in which no tool can run:
       *  the loop's own system and tools (their `execute` removed — see the
       *  comment at the budget fallback below), the conversation, then
       *  `prompt`. Returns the answer (text, or the object in schema mode),
       *  or undefined when there is none; a tool call made anyway runs
       *  nothing and is not recorded. */
      const forceAnswer = async (prompt: string): Promise<unknown> => {
        // Streamed for the same severed-connection reason as the main loop —
        // this single turn emits the ENTIRE final answer.
        const forcedPrompt = { role: "user" as const, content: prompt };
        const forced = streamText({
          model,
          // The loop's own system prompt, as the loop sends it.
          system: instructions,
          tools: stripExecute(tools),
          ...callSettings,
          ...(useSchema ? { output: Output.object({ schema: jsonSchema(cfg.schema) }) } : {}),
          // The conversation as the model saw it — the thread, this turn's
          // task, what was generated; from the compaction boundary, if there
          // was one — then the forced prompt: the nudge's shape.
          messages: [...conversation(), forcedPrompt] as any,
        } as any);
        // Schema mode streams the object as text (`Output.object`), not as a
        // final_answer call: the tap reads that JSON for `text`.
        if (useSchema) replyTap?.object();
        await drain(forced);
        const forcedSteps = await forced.steps;
        const fu = usageFromSteps(forcedSteps);
        usage = addUsage(usage, fu);
        cost += stepsCost(forcedSteps);
        if (((await forced.toolCalls) as unknown[]).length) {
          // A tool call despite the instruction: it ran nothing and answers
          // nothing, and it is not recorded — a call without its result in
          // the session store would fail the thread's next request.
          console.warn("[agent] the forced final-answer turn called a tool instead of answering; nothing to salvage.");
          return undefined;
        }
        // The record keeps this turn too.
        bankedMessages.push(forcedPrompt, ...((((await forced.response) as any)?.messages ?? []) as any[]));
        const got: unknown = useSchema ? await (forced as any).output : ((await forced.text) ?? "").trim();
        return got === "" ? undefined : got;
      };
      /** The prompt of the answer turn after a tool ended the turn. */
      const stoppedPrompt = () =>
        `The \`${stoppedBy}\` tool ended this turn — do NOT call any tools. Answer now from the results above${useSchema ? ", as the structured answer" : ""}: ` +
        `say what was done and what is still waiting.${contract ? `\n\n${contract}` : ""}`;

      if (!terminal) {
        let result = res.text || lastText;
        if (stoppedBy) {
          try {
            const got = await forceAnswer(stoppedPrompt());
            if (typeof got === "string") result = got;
          } catch (e) {
            giveUp("answer turn after a stop", e);
          }
        }
        console.log(`[agent] completed in ${Date.now() - startTime}ms (${stepsUsed} steps)`);
        return await finish({ result, steps: stepsUsed, usage, cost });
      }

      // Both answer modes end on final_answer: its text (finalAnswer) or the
      // caller's object (schema). Everything below is SALVAGE for a loop that
      // ended without it — or, in schema mode, with a degenerate one.
      let answer: unknown = finalAnswerOf(steps);

      /** Resume the REAL tool loop once from the whole conversation so far,
       *  with `nudge` as the next user turn — the model can still finish file
       *  work before answering. Banks the new steps' usage, cost, text and
       *  messages; returns them. */
      const continueLoop = async (nudge: { role: "user"; content: string }, budget: number) => {
        const nudger = new ToolLoopAgent({
          model,
          instructions,
          tools,
          maxOutputTokens,
          // At least a few turns even when the stop came near the cap —
          // finishing file work takes more than one call.
          stopWhen: [finalAnswered, isStepCount(Math.max(4, budget)), toolStopped],
          ...callSettings,
          prepareStep,
          onStepEnd,
        });
        // The record keeps the nudge that drives these turns (onStepEnd banks
        // what they generate); the request is the conversation as it stands.
        bankedMessages.push(nudge);
        const nudged = await nudger.stream({ messages: conversation() as any });
        await drain(nudged);
        const nudgedSteps = (await nudged.steps) ?? [];
        stepsUsed += nudgedSteps.length;
        noteText(nudgedSteps);
        const nu = usageFromSteps(nudgedSteps);
        usage = addUsage(usage, nu);
        cost += stepsCost(nudgedSteps);
        return nudgedSteps;
      };

      // PREMATURE text-only stop: the model narrated ("now let's copy this…")
      // instead of calling a tool, which ends the SDK loop even with budget
      // remaining — observed live losing a 62-minute research session whose
      // deliverable needed two more tool calls. Unlike the no-tools forced
      // turn below, resuming the REAL tool loop can still finish that work:
      // continue the session ONCE with the remaining budget and a nudge to
      // either keep working or call final_answer. A second tool-less stop
      // falls through to the forced turn / last-text fallback as before.
      // A tool that ended the turn is never nudged back into the tool loop.
      if (!stoppedBy && classifyFinalAnswerStop(answer !== undefined, stepsUsed, cfg.maxSteps) === "nudge") {
        console.warn(
          `[agent] Loop ended tool-lessly at ${stepsUsed}/${cfg.maxSteps} steps without final_answer; nudging the loop once.`,
        );
        try {
          const nudgedSteps = await continueLoop(
            {
              role: "user",
              content:
                "You stopped by sending a message without any tool call — that ends your run, and you have NOT called final_answer. " +
                "If the task is genuinely complete, verify your deliverables now and call final_answer. Otherwise continue the work " +
                "with tool calls. Do not stop again without calling final_answer.\n\n" +
                contract,
            },
            cfg.maxSteps - stepsUsed,
          );
          answer = finalAnswerOf(nudgedSteps);
        } catch (e) {
          giveUp("nudge continuation", e);
        }
      }

      // The loop ended (budget exhausted, or the nudge also stopped tool-lessly)
      // WITHOUT calling final_answer, so we'd otherwise return a stray reasoning
      // sentence and lose the whole (expensive) exploration. Salvage it: force
      // ONE answer turn that must emit the final answer now, continuing the
      // full session. The request is the loop's own PREFIX — `system`, the
      // same `tools` (their `execute` removed, so a call the model makes
      // anyway runs nothing) and `providerOptions` — then the conversation
      // and the forced prompt, which tells the model not to call tools. Under
      // Anthropic's preserved thinking (Fable 5.1 / Opus 5.5) a replayed
      // thinking block is bound to system + tools + the messages before it,
      // so a request that dropped either was a 400 on an enforced account —
      // and a whole-cache miss everywhere, the tools heading the cached
      // prefix. Schema mode still asks for the object through the SDK's
      // output grammar: a single answer turn is what the grammar is for; it
      // is over a tool LOOP that it fails (see the header). Beside tools the
      // provider sends it as `output_config.format` (Opus 4.1 and every model
      // since) — a request field outside system / tools / messages, so not
      // part of the bound prefix; on Sonnet 4 / Opus 4 the SDK's fallback
      // appends a `json` tool and forces it, which changes the tool set and
      // misses the cache as the no-tools request always did — those models
      // have no preserved thinking to break.
      if (answer === undefined) {
        console.warn(
          stoppedBy
            ? `[agent] the \`${stoppedBy}\` tool ended the turn; one answer turn with no tools.`
            : "[agent] No final_answer tool call; forcing a final-answer turn.",
        );
        try {
          const got = await forceAnswer(
            stoppedBy
              ? stoppedPrompt()
              : `You have used your entire exploration budget — do NOT call any tools. Using everything you learned above, produce the final ${useSchema ? "structured " : ""}answer NOW.\n\n${contract}`,
          );
          if (got !== undefined) answer = got;
        } catch (e) {
          giveUp(stoppedBy ? "answer turn after a stop" : "forced final-answer turn", e);
        }
      }

      if (useSchema) {
        if (answer === undefined) {
          throw new Error(
            `agent: no structured answer after ${stepsUsed} step(s): the model never called final_answer, and the forced turn produced none`,
          );
        }
        // DEGENERATE answer: final_answer was called with required strings
        // that are empty or filler — a model that bailed early (observed live
        // in a hill-climb: 3 of 8 authoring generations answered `summary: ""`
        // at 5-8 of 200 steps, one echoing a version it never published).
        // Same remedy as the tool-less stop: resume the real loop once and
        // demand a complete answer. A second degenerate answer is returned
        // as-is — the caller's own fallbacks take it from there.
        const bad = degenerateSchemaFields(cfg.schema, answer);
        if (bad.length && stepsUsed < cfg.maxSteps && !stoppedBy) {
          console.warn(
            `[agent] Structured answer left required field(s) empty/filler (${bad.join(", ")}) at ${stepsUsed}/${cfg.maxSteps} steps; nudging the loop once.`,
          );
          try {
            const nudgedSteps = await continueLoop(
              {
                role: "user",
                content:
                  "Your final_answer call ended your run, but it left " +
                  `required field(s) empty or filler: ${bad.join(", ")}. That answer is what the harness harvests — ` +
                  "an empty field there wastes the whole run. If work remains (something you still had to publish, " +
                  "create, or verify), continue it with tool calls now. Then call final_answer again with EVERY required " +
                  "field filled with real values: never a placeholder, never an empty string.",
              },
              cfg.maxSteps - stepsUsed,
            );
            // The continuation may have done real work (a publish) before
            // answering, so its object is the fresher one — keep it unless it
            // is WORSE than what we already had (or absent).
            const nudgedObject = finalAnswerOf(nudgedSteps);
            const stillBad = nudgedObject === undefined ? bad : degenerateSchemaFields(cfg.schema, nudgedObject);
            if (nudgedObject !== undefined && stillBad.length <= bad.length) answer = nudgedObject;
            if (stillBad.length) {
              console.warn(`[agent] nudged structured answer still has empty/filler field(s): ${stillBad.join(", ")}`);
            }
          } catch (e) {
            giveUp("schema nudge continuation", e);
          }
        }
        console.log(`[agent] completed in ${Date.now() - startTime}ms (${stepsUsed} steps, structured)`);
        return await finish({ result: JSON.stringify(answer), object: answer, steps: stepsUsed, usage, cost });
      }

      let final = typeof answer === "string" ? answer : answer === undefined ? "" : JSON.stringify(answer);
      if (!final && lastText) {
        final = `${lastText}\n\n(Note: model did not invoke final_answer; using last reasoning text.)`;
      }
      console.log(`[agent] completed in ${Date.now() - startTime}ms (${stepsUsed} steps)`);
      return await finish({ result: final, steps: stepsUsed, usage, cost });
    } catch (e) {
      if (!isCancelledError(e) && (bankedSteps.length || bankedCost)) {
        try {
          withUsage(e, { modelCalls: bankedSteps.length, usage: bankedUsage, cost: bankedCost });
        } catch {
          // an error that takes no mark (frozen) fails the step as it is
        }
      }
      throw e;
    } finally {
      session?.release();
      await closeMcp?.();
    }
  },
});
