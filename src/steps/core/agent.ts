import { z } from "zod";
import type { ArtifactsCapability, SecretsCapability } from "../../capabilities.js";
import { listedFileSchema, loadListedFiles, messageParts, type ListedFile } from "../../ai/attachments.js";
import { loadAieo, resolveModel, createWebTools, modelProvider, stepAuth, type ResolvedModel } from "../../llm.js";
import { PROMPT_CACHE_TTL_MS, promptCachePolicy, splitCanonicalModel, type PromptCacheTtl } from "../../aieo/cache.js";
import { exchangeOf, idProblem, threadAttachments, type OpenSession, type SessionsCapability } from "../../session-store.js";
import { defineStep, type RunAttachment, type StepContext, withAccessedNodes, withMessages, withUsage, workflowOf } from "../../core.js";
import { assembleGlimmerContext, type GlimmerAssemblyResult } from "../../glimmer-context.js";
import { proposalResultLines, proposalsOf } from "../../proposals.js";
import { RESTART_PREFIX } from "../../ai/notifier.js";
import { randomUUID } from "node:crypto";
import { isCancelledError } from "../../run-control.js";
import { AGENT_RETAIN, cachedSystem, compactAtFromEnv, compactionMessage, overMark, resultCapChars, stripExecute, summarize } from "../../compaction.js";
import { SYSTEM_WRITER } from "../../system-workflows.js";
import { answerFromText, grantTools, missingRequired, schemaAnswerTool, SCHEMA_ANSWER_CONTRACT, settleTools, summarizeForEvent, toolNameFor, wrapToolsWithEmit, wrapToolsWithMask, writerOf, type ToolCalls } from "../../agent-tools.js";
import { usageFromResult, usageFromSteps, usageForCost, addUsage, emptyUsage, reportedCost, type TokenUsage } from "../../pricing.js";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, dirname, isAbsolute, relative, sep } from "node:path";
import os from "node:os";
import { pathInside } from "../../links.js";

// strut's tools for an agent moved to src/agent-tools.ts (shared with
// acp/prompt); what callers and tests import from here still resolves.
export { answerFromText, buildRegistryTools, expandAgentTools, holdSubAgent, maskDeep, missingRequired, registryToolModelOutput, wrapToolsWithEmit, wrapToolsWithMask } from "../../agent-tools.js";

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
 * google | openrouter | xai | maple | numes | tokenfactory | tinker), lazy-loaded. Needs the provider's key in env
 * (ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_API_KEY / OPENROUTER_API_KEY /
 * XAI_API_KEY / MAPLE_API_KEY / NUMES_API_KEY / TOKENFACTORY_API_KEY / TINKER_API_KEY) and `git` + `rg` on PATH for the repo tools. Output: { result, object?, steps, usage, cost }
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

import { runCmd, runShellProcess, killGroups, startLocal, OUTPUT_TRUNCATED, type Leftover, type ProcessResult, type StartProgram } from "../../shell.js";
import { cwdProblem } from "../../agent-launcher/shape.js";
import { handToSandbox } from "../../agent-launcher/runs.js";
/** `maskSecretValues` lives in shell.ts (shared with the exec step); re-exported
 *  here because it is part of the agent step's tested surface. */
export { maskSecretValues } from "../../shell.js";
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

/** How much of rg's `path:line:` output `fulltextSearch` reads (a few
 *  thousand matching lines), how long its answer may be, and how many line
 *  numbers it gives a file (the count is whole), so a few busy files do not
 *  crowd the rest out. */
const SEARCH_RAW_CHARS = 200_000;
const SEARCH_MAX_CHARS = 10_000;
const SEARCH_FILE_LINES = 20;

/** Ripgrep across cwd, grouped by file with hit counts + line numbers. rg
 *  prints `path:line:` and never the line itself (`-M 1`: every matching
 *  line is "omitted" as too long). With the line, one long one (a docs
 *  paragraph, minified code) filled the output cap alone and the answer named
 *  1 file of the 132 that matched, with no sign it was cut (2026-12-10). `--`
 *  ends the options, so a query is never read as a flag (`--pre=<cmd>` runs a
 *  command, and the builder has this tool without bash). */
export async function fulltextSearch(query: string, cwd: string, start: StartProgram): Promise<string> {
  if (!existsSync(cwd)) return "Working directory does not exist";
  let raw: string;
  try {
    raw = await runCmd("rg", ["--glob", "!dist", "--ignore-file", ".gitignore", "-n", "-M", "1", "--", query, "./"], cwd, 5000, SEARCH_RAW_CHARS, start);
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
    .map(([file, ls]) => `${ls.length}\t${file} (lines: ${ls.slice(0, SEARCH_FILE_LINES).join(", ")}${ls.length > SEARCH_FILE_LINES ? ", …" : ""})`)
    .join("\n");
  const more = "\n\n[... more matches than shown: narrow the query ...]";
  if (out.length > SEARCH_MAX_CHARS) return out.slice(0, SEARCH_MAX_CHARS) + more;
  return raw.endsWith(OUTPUT_TRUNCATED) ? out + more : out;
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
 *  Relative paths are resolved against the primary root (`roots[0]`). The
 *  result is the REAL path, and a link out of the root it is in is refused
 *  (the link rule, src/links.ts): the edits open what was checked. */
function resolveInCwd(p: string, roots: string | string[]): string {
  const rootList = (Array.isArray(roots) ? roots : [roots]).map((r) => resolve(r));
  const target = resolve(isAbsolute(p) ? p : join(rootList[0], p));
  const root = rootList.find((root) => target === root || target.startsWith(root + sep));
  if (!root) throw new Error(`path "${p}" escapes the working directory`);
  return pathInside(root, relative(root, target));
}

/**
 * Pure handler for the str_replace-based text editor tool: view / create /
 * str_replace / insert, sandboxed to `cwd`. Mirrors Anthropic's tool contract
 * (1-indexed line numbers, exactly-one-match str_replace, `insert_line` 0 =
 * top-of-file) so it backs both the provider-defined anthropic tool and the
 * generic fallback. Returns a human-readable string (errors as `Error: …`).
 * `made` is given what a `create` made that was not there: the first folder
 * it made, else the file (`textEditIn`).
 */
export function textEdit(input: TextEditInput, roots: string | string[], maxChars = FILE_VIEW_MAX_CHARS, made?: string[]): string {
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
      const fresh = mkdirSync(dirname(target), { recursive: true }) ?? (existsSync(target) ? undefined : target);
      writeFileSync(target, input.file_text ?? "");
      if (fresh) made?.push(fresh);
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

/**
 * Where the agent's edit tool reaches: the working dir, and in `local` mode
 * strut's temp folder, which the agent's `bash` shares. Not in container
 * mode: `bash` has its sandbox's own /tmp there, so a file made in strut's
 * would be one it never sees, and strut's is outside every sandbox
 * (plans/agent-containers.md §2.1).
 */
export function editRoots(cwd: string, sandboxed: boolean): string[] {
  return sandboxed ? [cwd] : [cwd, os.tmpdir()];
}

/**
 * `textEdit` where a sandbox's programs work on the same files (container
 * mode, plans/agent-containers.md §2.3 "Owners"). strut writes a file
 * itself, as root, so what a `create` makes inside one of `folders` (a
 * sandbox's) is handed to the sandbox's user: its `bash` can then change it,
 * write beside it and remove it. Without `folders` (`local` mode), `textEdit`
 * as it is.
 */
export async function textEditIn(input: TextEditInput, roots: string | string[], maxChars: number | undefined, folders: readonly string[] | undefined): Promise<string> {
  const made: string[] = [];
  const out = textEdit(input, roots, maxChars, made);
  if (folders && made.length) {
    // `made` holds real paths (the link rule), so each folder's real path too.
    const real = folders.flatMap((f) => {
      try {
        return [realpathSync(f)];
      } catch {
        return []; // not on strut's side: the sandbox's home
      }
    });
    await handToSandbox(...made.filter((p) => real.some((f) => p.startsWith(f + sep))));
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
 *
 * `startsOnly` (the step's `stream` off): each answer's start alone, as one
 * `reply.delta` with no text when its `text` begins, never the text: what
 * tells a page the reply is being written (src/turn-doing.ts).
 */
export function createReplyTap(opts: {
  emit: (e: Record<string, unknown>) => Promise<void>;
  path: string;
  mode: "schema" | "text" | "none";
  parsePartialJson: (t: string) => Promise<{ value: unknown }>;
  /** How long text is buffered before it is written; REPLY_DELTA_MS. */
  batchMs?: number;
  /** Mark each answer's start with an empty delta, and write no text. */
  startsOnly?: boolean;
}): ReplyTap {
  const { emit, path, mode, startsOnly } = opts;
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
  let marked: string | undefined; // `startsOnly`: the call already marked

  const write = () => {
    timer = undefined;
    if (!buf && !bufReset) return;
    const event = { type: "reply.delta", path, call: bufCall, text: buf, ...(bufReset ? { reset: true } : {}) };
    buf = "";
    bufReset = false;
    chain = chain.then(() => emit(event)).catch(() => {});
  };
  const push = (c: string, text: string) => {
    if (startsOnly) {
      if (c === marked) return;
      marked = c;
      const event = { type: "reply.delta", path, call: c, text: "" };
      chain = chain.then(() => emit(event)).catch(() => {});
      return;
    }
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
    if (startsOnly && c === marked) return;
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
 * of the one it wraps: `cause`, a RetryError's `lastError`). `model` names
 * the model and its route (`google/gemini-4-neon through the gateway`): the
 * SDK's own words name its client, and a gateway reaches Gemini and Grok on
 * its OpenAI-compatible route, so their errors said "OpenAI".
 */
export function streamError(err: unknown, stepsDone: number, model?: string): unknown {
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
  return new AgentStreamError(`agent failed after ${stepsDone} step(s)${model ? ` on ${model}` : ""}: ${said}${http}`, err);
}

/** Sent as a user turn when resuming after a severed stream. The model cannot
 *  see where the cut fell, so it must be told what did and didn't happen. */
const STREAM_ERROR_NUDGE =
  "Your previous message was interrupted mid-stream by a transient connection error; " +
  "nothing after the interruption was received. Continue from where the conversation " +
  "actually is: any tool call you were about to make never executed — issue it now, and " +
  "do not repeat work already done or text already written.";

// ── a turn a restart cut off ─────────────────────────────────────────────────
//
// A turn banks itself as it goes in its step's own records (`ctx.records`,
// a file beside the run log the step drops when it ends), so a message is
// never kept twice: the turn's `step.end` holds it once the turn is over.
// The run log gets one marker, `<path>#turn/0` `{ id }`: the per-step
// journal a durable resume hands back as `ctx.journal`, and that "re-run
// from here" and a changed upstream step drop, so their turn starts over. A
// step the process died in has no `step.end`, so a resume runs it again, and
// it goes on from its records instead of starting over (docs/agent-step.md
// "A turn a restart cut off").

/** The first record, before the first model call: what the turn sends
 *  after the thread, as sent. */
export interface TurnStart {
  /** The turn: its records count only under a marker with this id. */
  id: string;
  /** The thread's length when the turn began: a thread another turn moved
   *  on since is not continued. */
  thread: number;
  /** A compaction at open. */
  lead: unknown[];
  /** The task's text: the cwd preamble and the proposal lines change while
   *  the turn works, so it is never built again. Its files are the run's,
   *  read again as they were. */
  prompt: string;
  /** What the record held before the first model call (the checklist's note). */
  messages: unknown[];
  /** The proposals the task told (`markReported` at the commit). */
  told: string[];
}

/** As model step `step` ends (the SDK awaits it before the next call): what
 *  the record gained since the step before, and the totals. */
export interface TurnStep {
  step: number;
  messages: unknown[];
  steps: number;
  usage: TokenUsage;
  cost: number;
  context: number;
  /** The tool-call counter (`NNN` of the calls' event paths). */
  calls: number;
  compactions: number;
  compactedAt?: number;
  /** A tool ended the turn (`withStop`): only its answer turn is left. */
  stopped?: string;
}

/** As a tool call of model step `call` starts, before it runs. */
export interface TurnCall {
  call: number;
  tool: string;
  input: unknown;
}

export interface BankedTurn {
  start: TurnStart;
  /** Everything the record held at the last banked step, `start.messages` first. */
  messages: unknown[];
  last?: TurnStep;
  /** The calls of the step the cut fell in: started, results not kept. */
  cut: TurnCall[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The turn `records` hold for the step at `path`, or undefined when there
 *  is none to continue: no records (a turn that ended drops them), records
 *  the journal's marker does not name (dropped by "re-run from here"), or a
 *  thread another turn has moved on since (`thread`: its length now). */
export function bankedTurn(journal: Record<string, unknown> | undefined, records: unknown[], path: string, thread: number): BankedTurn | undefined {
  const first = records[0];
  const start = isRecord(first) && isRecord(first["start"]) ? (first["start"] as unknown as TurnStart) : undefined;
  const marker = journal?.[`${path}#turn/0`];
  if (!start || typeof start.prompt !== "string" || !isRecord(marker) || marker["id"] !== start.id) return undefined;
  if (start.thread !== thread) {
    console.warn(`[agent] a turn at ${path} was cut off, but its thread moved on since (${start.thread} → ${thread} messages); starting over.`);
    return undefined;
  }
  const messages = [...(start.messages ?? [])];
  let last: TurnStep | undefined;
  for (const r of records) {
    if (!isRecord(r) || typeof r["step"] !== "number") continue;
    last = r as unknown as TurnStep;
    messages.push(...(last.messages ?? []));
  }
  const cutIn = (last?.step ?? 0) + 1;
  const cut = records.filter((r): r is TurnCall => isRecord(r) && r["call"] === cutIn) as TurnCall[];
  return { start, messages, ...(last ? { last } : {}), cut };
}

/** The user turn a continued turn goes on with: what the model cannot see
 *  for itself, as the builder chat's `[restart-notification]` says it. */
export function restartNote(cut: TurnCall[]): string {
  const lines = [`${RESTART_PREFIX} The server restarted during this turn and cut it off; the messages above are every step it finished.`];
  if (cut.length) {
    const call = (c: TurnCall) => {
      const input = JSON.stringify(c.input) ?? "";
      return `${c.tool} ${input.length > 300 ? `${input.slice(0, 300)}…` : input}`;
    };
    lines.push(`In flight when it stopped, result not recorded: ${cut.map(call).join("; ")}. Check whether each took effect before repeating it.`);
  }
  lines.push("Go on with the task from where the messages above leave off.");
  return lines.join("\n");
}

/** The run's attachments (`ctx.attachments`) as user-message parts, read
 *  back from the run's artifacts — only the ones shown (`messageParts`). */
async function attachedParts(ctx: StepContext): Promise<unknown[]> {
  const artifacts = (ctx.services as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
  if (!artifacts) throw new Error("agent: this run has attachments but no artifacts capability to read them from");
  const files = await Promise.all(
    (ctx.attachments ?? []).map(async (r) => {
      const runId = r.runId ?? ctx.runId;
      return {
        name: r.name,
        mediaType: r.mediaType,
        size: r.size,
        savedAt: join(await artifacts.dir(runId), r.path),
        bytes: async () => Buffer.from(await artifacts.read(runId, r.path)),
      };
    }),
  );
  return messageParts(files);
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
    parts: await messageParts(loaded.map((a) => ({ name: a.name, mediaType: a.mediaType, size: a.bytes.length, savedAt: a.savedAt, bytes: async () => a.bytes }))),
  };
}

/** The `tags` a turn's line keeps: the non-empty ones, or nothing. */
function turnTags(tags: Record<string, string> | undefined): Record<string, string> | undefined {
  const kept = Object.entries(tags ?? {}).filter(([, v]) => typeof v === "string" && v !== "");
  return kept.length ? Object.fromEntries(kept) : undefined;
}

/** What a compaction must not drop (the step's `carry`), the empty ones left out. */
interface Carried {
  text: string;
  rest?: string;
  tags?: Record<string, string>;
}
const carriedTexts = (carry: Array<Carried | null | undefined> | undefined): Carried[] =>
  (carry ?? []).flatMap((c) => (c?.text.trim() ? [{ ...c, text: c.text.trim(), ...(c.rest !== undefined ? { rest: c.rest.trim() } : {}) }] : []));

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
 *    the first turn that left messages: the gateway cannot round-trip the native web tools a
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
  // A turn a coding agent took over ACP (`agent`) left a line and no
  // messages: it fixed nothing about the thread strut replays.
  const replayed = session.turns.filter((t) => t.count > 0);
  const first = replayed[0];
  const last = replayed[replayed.length - 1];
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

/** The Anthropic prompt-cache lifetimes an agent step takes (`cacheTtl`). */
const CACHE_TTLS = Object.keys(PROMPT_CACHE_TTL_MS) as [PromptCacheTtl, ...PromptCacheTtl[]];

/** The longest Anthropic `cacheTtl` among `flow`'s `agent` steps (`"1h"` if
 *  any agent step requests `"1h"`, else `"5m"` when it has at least one agent
 *  step; `undefined` when it has none). */
export function flowCacheTtl(
  flow: { steps?: ReadonlyArray<{ type: string; config?: Record<string, unknown> }> } | null | undefined,
): PromptCacheTtl | undefined {
  const agents = flow?.steps?.filter((s) => s.type === "agent") ?? [];
  if (!agents.length) return undefined;
  return agents.some((s) => s.config?.["cacheTtl"] === "1h") ? "1h" : "5m";
}

/** How long a turn of `flow` running on `model` (canonical `"provider/modelId"`
 *  or `{ provider, modelId }`) keeps a guaranteed prompt cache warm, in ms:
 *  model- and provider-aware via `promptCachePolicy`. Returns `undefined` for
 *  best-effort/no-cache providers, ACP agents, unknown models, or flows with
 *  no agent step. */
export function flowCacheTtlMs(
  flow: { steps?: ReadonlyArray<{ type: string; config?: Record<string, unknown> }> } | null | undefined,
  model?: string | { provider: string; modelId: string },
): number | undefined {
  const requested = flowCacheTtl(flow);
  if (!requested || !model) return undefined;
  const target = typeof model === "string" ? splitCanonicalModel(model) : model;
  if (!target) return undefined;
  return promptCachePolicy(target.provider, target.modelId, requested).ttlMs;
}

/** What only strut's own loop reads: a turn on an ACP agent ignores it. */
const LOOP_ONLY = ["maxSteps", "cacheTtl", "toolFilter", "reasoning", "retain", "carry", "stream", "bashTimeoutMs", "provider", "finalAnswer", "returnMessages"];
/** What strut does not hand an agent it doesn't run: a secret, which it
 *  could not mask out of the agent's own shell before the agent's model
 *  reads it (plans/agent-containers.md open question 19), and the SSH agent. */
const NOT_PASSED = ["secretsEnv", "sshKeys"];

/**
 * The turn on a coding agent over ACP (`agent`, plans/agent-containers.md
 * §9.1): acp/prompt's own `run`, handed the prompt, the grants, the reply's
 * shape, the thread, the folder and the model. `system` is acp/prompt's
 * `system`: an agent that takes a system prompt (Claude's) gets the
 * thread's first one as its own, after its built-in one, every turn; any
 * other has it head the thread's first message. The files on the prompt (`attachments`) go as acp/prompt sends
 * them: a link to each, and an image shown when the agent takes images.
 * Each input in LOOP_ONLY or NOT_PASSED that the step was given (anything
 * but its default) is named in a `note` event before the turn.
 * With `session`, the turn holds strut's thread of that name, as strut's own
 * agent does (a second turn is `session_busy:`), and a turn that succeeds
 * commits a line to it with no messages: the agent keeps the conversation
 * itself. The line is what strut reads of a thread's turns: the wake's
 * anchor and its cap (src/wake.ts), the Recent Work hash (`tags`), the jobs
 * and files of its turns.
 * The output is acp/prompt's with `result` and `session` as this step's
 * own, so a workflow reads one step either way. A scripted turn (`reply`)
 * calls no model, so no agent either: the agent's thread never hears of it.
 */
async function acpAgentTurn(cfg: Record<string, any>, cwd: string, ctx: StepContext): Promise<Record<string, unknown>> {
  const session = cfg.session ? { session: { id: cfg.session as string } } : {};
  if (cfg.reply !== undefined) {
    if (cfg.schema == null) throw new Error("agent: `reply` scripts a structured answer, so it needs `schema`");
    const missing = missingRequired(cfg.schema, cfg.reply);
    if (missing.length) throw new Error(`agent: \`reply\` is missing required field(s): ${missing.join(", ")}`);
    return { result: JSON.stringify(cfg.reply), object: cfg.reply, text: "", ...session };
  }
  const shape = (agentStep.input as unknown as z.ZodObject).shape as Record<string, z.ZodType>;
  const given = (keys: string[]) => keys.filter((k) => JSON.stringify(cfg[k]) !== JSON.stringify(shape[k]!.safeParse(undefined).data));
  const ignored = given(LOOP_ONLY);
  const held = given(NOT_PASSED);
  const emit = ctx.emit as unknown as ((e: Record<string, unknown>) => Promise<void>) | undefined;
  if ((ignored.length || held.length) && emit && ctx.path) {
    const said = [ignored.length ? `ignores ${ignored.join(", ")} (strut's own loop)` : "", held.length ? `does not pass ${held.join(", ")} to the agent` : ""];
    // `000`: before the turn's own events, which count from 001.
    const path = `${ctx.path}/000-note`;
    await emit({ type: "step.start", path, stepType: "note" });
    await emit({ type: "step.end", path, stepType: "note", output: `On ${cfg.agent} over ACP, this step ${said.filter(Boolean).join(" and ")}.` });
  }
  const { default: acp } = await import("../lib/acp/prompt.js");
  const sessions = cfg.session ? (ctx.services as { sessions?: SessionsCapability } | undefined)?.sessions : undefined;
  const thread = sessions ? await sessions.open(cfg.session, { runId: ctx.runId, path: ctx.path }) : undefined;
  // A turn the runner stopped waiting on never reaches the `finally`.
  if (thread) ctx.onRunEnd?.(() => thread.release());
  try {
    // What the thread has not been told (plans/proposals.md §5), as strut's
    // own loop does: the decisions on its proposals before the prompt, a
    // line the prompt already carries (a wake on that decision) not twice,
    // stamped told once the turn commits.
    const proposals = thread ? proposalsOf(ctx.services) : undefined;
    const toTell = proposals ? await proposals.unreported(cfg.session).catch(() => []) : [];
    const told = proposalResultLines(toTell).filter((l) => !cfg.prompt.includes(l));
    const out = await acp.run(
      acp.input.parse({
        agent: cfg.agent,
        cwd,
        prompt: told.length ? `${told.join("\n")}\n\n${cfg.prompt}` : cfg.prompt,
        session: cfg.session,
        mode: cfg.mode,
        model: cfg.model,
        agentTools: cfg.agentTools,
        approve: cfg.approve,
        mcp: cfg.mcp,
        schema: cfg.schema,
        system: cfg.system,
        attachments: cfg.attachments,
      }),
      ctx,
    );
    if (thread) {
      await thread.commit({
        system: cfg.system,
        messages: [],
        record: {
          workflow: workflowOf(ctx),
          runId: ctx.runId,
          path: ctx.path,
          ...(ctx.actor ? { actor: ctx.actor } : {}),
          ...(ctx.principal ? { principal: ctx.principal } : {}),
          ...(ctx.job ? { job: ctx.job } : {}),
          ...(cfg.attachments === true && ctx.attachments?.length ? { attachments: ctx.attachments } : {}),
          ...(ctx.wake ? { wake: true as const } : {}),
          ...(turnTags(cfg.tags) ? { tags: turnTags(cfg.tags) } : {}),
          exchange: exchangeOf(cfg.message ?? cfg.prompt, out.object ?? out.text),
          provider: "acp",
          model: cfg.agent,
          routed: false,
          ...(typeof out.cost === "number" ? { cost: out.cost } : {}),
        },
      });
      if (toTell.length) await proposals?.markReported(toTell.map((p) => p.id)).catch(() => {});
    }
    return { ...out, result: out.object !== undefined ? JSON.stringify(out.object) : out.text, ...session };
  } finally {
    thread?.release();
  }
}

const agentStep = defineStep({
  type: "agent",
  description:
    `Autonomous tool-using sub-agent (AI SDK ToolLoopAgent) over a working dir: it explores and edits files with built-in tools (repo_overview, fulltext_search, bash, str_replace_based_edit_tool; web_search + web_fetch on any provider — native on anthropic, elsewhere Exa search via EXA_API_KEY plus a guarded HTTP fetch; file_summary when the \`stakgraph\` CLI is on PATH), plus any registry steps exposed through agentTools, and the tools of the MCP servers the run was launched with (\`mcp\`, on by default). ` +
    `Use it for open-ended work a fixed DAG can't express — diagnose and fix a codebase, drive an app, research a question — and always when a hard stop must still produce a deliverable; prefer the loop step for a fixed repeat. ` +
    `Keep arithmetic and format conversion out of its head: expose a tool step for it (e.g. timestamp hh:mm:ss / mm:ss / seconds → seconds, offsets, end times) or return a typed schema that code post-processes. ` +
    `It returns a free-form report (finalAnswer), a structured object (schema), or the final text. Needs the provider's key (secret store or env), and git + rg on PATH for the built-ins (toolFilter: ['none'] needs neither). Output: { result, object?, steps, usage, cost } (+ messages when returnMessages; + session: { id, turn, offset } when session is set; + stopped: { tool } when a tool ended the turn). With \`agent\`, a coding agent over ACP (Claude Code, Codex, …) takes the turn instead, with the same tools and reply shape.\n\n` +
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
    carry: z
      .array(z.object({ text: z.string(), rest: z.string().optional(), tags: z.record(z.string(), z.string()).optional() }).nullish())
      .optional()
      .describe(
        "What a compaction must not drop, as it is: text an earlier step put at the head of the prompt, or left out because the thread had it (`context/memory`'s and `context/recent`'s `carry`). After any compaction, at the open of the turn or in the middle of it, the next request holds each, after the summary; `rest` is what of it this turn's prompt does not already have, which is all that follows a summary at the open. `tags` are then kept on the turn's line as `carried`, which those steps read back. An empty one is nothing.",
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
      .describe("anthropic | openai | google | openrouter | xai | maple | numes | tokenfactory | tinker — usually omitted (inferred from `model`)"),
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
      .enum(CACHE_TTLS)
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
        "emit the reply as it is written: `reply.delta` run events { path, call, text, reset? } (batched ~50 ms, kept in the run log, never sent by the events sink). Schema mode streams the `text` field of the structured answer (put it first in the schema); with no schema and no finalAnswer, the assistant text. Off: one `reply.delta` with empty `text` as each answer's text begins (the step's own, not a sub-agent's), so a page can say the reply is being written.",
      ),
    returnMessages: z
      .boolean()
      .default(false)
      .describe(
        "ALSO include the full session (`messages`) in the OUTPUT. The session is always recorded on this step's step.end event; this puts it in the data flow too, where it bloats run.json, templates and a parent agent's tool result — turn on only for a fork/sub-agent that needs the transcript as data.",
      ),
    agent: z
      .string()
      .optional()
      .describe(
        "Hand THIS TURN to a coding agent over ACP (Agent Client Protocol) instead of strut's own, as acp/prompt's `agent`: a preset (claude, codex, goose, gemini, antigravity, opencode) or the command line of any ACP agent. It brings its own login, model and tools, and gets the prompt, the files on it (attachments: a link to each, and an image shown when the agent takes images), agentTools, approve, schema (as final_answer: `object` is its last call's input), session, cwd and model (when it offers that one); `system` is its system prompt when it takes one (Claude's), else it opens a thread's first message. What only strut's own loop reads (maxSteps, cacheTtl, toolFilter, …) is ignored, and secretsEnv and sshKeys are not passed: the run's events say which. Output: acp/prompt's, with `result` and `session: { id }` as here. Unset or empty: strut's own agent.",
      ),
    mode: z
      .enum(["plan", "edit", "auto"])
      .optional()
      .describe("With `agent`: how much it may do, as acp/prompt's `mode`. plan: look only. edit (the default): edit files; commands only inside the agent's own sandbox. auto: anything"),
    glimmerDynamicContext: z
      .boolean()
      .default(false)
      .describe(
        "Opt-in Glimmer dynamic prompt and toolset assembly from verified, fresh Epistemic Graph nodes (strictly excluding namespace = 'sealed'). Default `false`: existing workflows and agents are unaffected.",
      ),
    glimmerContext: z
      .object({
        concept: z.string().optional().describe("Target Concept root name whose subtree is walked for verified context."),
        candidateConcepts: z.array(z.string()).optional().describe("Optional additional Concept names to evaluate."),
        includeSubtree: z.boolean().optional().describe("Include descendant Concepts under `concept` via PARENT_OF (default true)."),
        freshnessDays: z.number().min(1).max(365).optional().describe("Freshness window in days before supported evidence is treated as stale (default 7)."),
        maxConcepts: z.number().int().min(1).max(50).optional().describe("Maximum verified Concepts to inline in the prompt section (default 6)."),
        maxDocsChars: z.number().int().min(100).max(40_000).optional().describe("Character cap per Concept's docs (default 4000)."),
        maxTools: z.number().int().min(1).max(200).optional().describe("Optional cap on dynamically selected verified tools."),
        alwaysIncludeConcepts: z.array(z.string()).optional().describe("Core Concept names never dropped even when unverified or stale."),
        alwaysIncludeTools: z.array(z.string()).optional().describe("Core tool step types never dropped even when unverified or stale."),
      })
      .optional()
      .describe("Configuration for opt-in Glimmer dynamic context assembly (ignored unless `glimmerDynamicContext: true`)."),
  }),
  output: z.any(),
  async run(cfg, ctx) {
    const { ToolLoopAgent, Output, tool, isStepCount, jsonSchema, streamText, parsePartialJson } = await import("ai");
    // No `cwd`: the run's artifact dir, as exec's, so files flow between the
    // run's steps by relative path and stay with the run.
    const artifacts = (ctx?.services as { artifacts?: ArtifactsCapability } | undefined)?.artifacts;
    if (!cfg.cwd && !(artifacts && ctx?.runId)) throw new Error("agent: no artifacts capability in ctx.services — set `cwd`");
    const cwd = cfg.cwd || (await artifacts!.dir(ctx!.runId));
    // Container mode: the run's sandbox mounts the run's folder and its
    // job's, nothing else, so a host's own checkout is refused (§2.3).
    const outside = ctx?.sandbox ? cwdProblem(cwd, ctx.sandbox.folders) : null;
    if (outside) throw new Error(`agent: ${outside}: in container mode an agent works in its run's or its job's folder`);

    if (cfg.session !== undefined) {
      const problem = idProblem(cfg.session);
      if (problem) throw new Error(`agent: session "${cfg.session}" ${problem}`);
      // As a tool the MODEL would be choosing the id: a read door into any
      // thread whose name it can guess.
      if (ctx?.agentTool) throw new Error("agent: a sub-agent (an agent called as a tool) cannot take a `session`");
    }
    // A coding agent over ACP takes the turn instead (plans/agent-containers.md §9.1).
    if (cfg.agent?.trim()) {
      // As a tool the MODEL would be choosing it: a command line strut runs.
      if (ctx?.agentTool) throw new Error("agent: a sub-agent (an agent called as a tool) cannot take an `agent`");
      return acpAgentTurn(cfg, cwd, ctx);
    }

    // Model/provider resolution via aieo (shared with mcp) through strut's
    // resolver (src/llm.ts): friendly aliases ("sonnet", "grok"), canonical
    // ids ("openrouter/moonshotai/kimi-k2.6"), provider inference, keys via
    // the secrets boundary (secret store → env), LLM gateway routing and a
    // timeout-wrapped fetch. The PROVIDER is needed now (provider-specific
    // tools below) and is keyless; the key + client are resolved LAST.
    const { computeSessionCost } = await loadAieo();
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
        execute: async (input: TextEditInput) => textEditIn(input, editRoots(cwd, !!ctx?.sandbox), resultCap, ctx?.sandbox?.folders),
      });
      providerOptions = { anthropic: { cacheControl: { type: "ephemeral", ttl: cfg.cacheTtl } } };
    }
    // What every model call of this step sends beside the conversation — the
    // loop, the nudge, the forced answer and the summarizer alike, so they
    // share one cache (an effort change invalidates the cached messages).
    // Tinker models always run at high effort (Qwen4 rejects "medium").
    const reasoning = provider === "tinker" ? "high" : cfg.reasoning;
    const callSettings = { ...(providerOptions ? { providerOptions } : {}), reasoning };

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
    const bashEnv: Record<string, string> = { ...secretEnv, ...(ctx?.dataRoot ? { STRUT_DATA_ROOT: ctx.dataRoot } : {}) };
    let sshNote = "";
    if (cfg.sshKeys.length && process.platform !== "win32") {
      const secrets = (ctx?.services as { secrets?: SecretsCapability } | undefined)?.secrets;
      if (!secrets) throw new Error("agent: sshKeys requires the secrets capability (ctx.services.secrets)");
      // In container mode its socket is in the run's socket folder, which the
      // sandbox mounts (plans/agent-containers.md §4).
      const sshAgent = await serveSshAgent(
        async () => (await Promise.all(cfg.sshKeys.map((name: string) => secrets.get(name)))).filter((v): v is string => !!v),
        ctx?.sandbox ? { dir: ctx.sandbox.sockets } : {},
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
    const editorTool = tool({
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
      execute: async (input: TextEditInput) => textEditIn(input, editRoots(cwd, !!ctx?.sandbox), resultCap, ctx?.sandbox?.folders),
    });
    allTools.str_replace_based_edit_tool = textEditorTool ?? editorTool;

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

    // Opt-in Glimmer dynamic context & toolset assembly (default OFF: zero graph
    // reads and zero changes to prompts or tools unless `glimmerDynamicContext: true`).
    let glimmerAssembly: GlimmerAssemblyResult | undefined;
    if (cfg.glimmerDynamicContext === true) {
      glimmerAssembly = await assembleGlimmerContext({
        task: cfg.message ?? cfg.prompt,
        graph: (ctx?.services as { graph?: import("../../graph/backend.js").GraphBackend } | undefined)?.graph,
        staticTools: cfg.agentTools,
        registry: ctx?.registry,
        pkg: ctx?.package,
        options: {
          ...(cfg.glimmerContext ?? {}),
          enabled: true,
        },
      });
    }
    const effectivePrompt = glimmerAssembly?.promptSection
      ? `${glimmerAssembly.promptSection}\n\n${cfg.prompt}`
      : cfg.prompt;
    const effectiveGrantCfg = glimmerAssembly ? { ...cfg, agentTools: glimmerAssembly.tools } : cfg;
    const glimmerMeta = glimmerAssembly
      ? {
          glimmerContext: {
            asOf: glimmerAssembly.asOf,
            freshnessDays: glimmerAssembly.freshnessDays,
            sealedExcluded: glimmerAssembly.sealedExcluded,
            conceptsSelected: glimmerAssembly.concepts.selected.map((c) => c.name),
            conceptsFallback: glimmerAssembly.concepts.fallbackUsed,
            ...(glimmerAssembly.concepts.fallbackReason ? { conceptsFallbackReason: glimmerAssembly.concepts.fallbackReason } : {}),
            toolsSelected: glimmerAssembly.tools,
            toolsFallback: glimmerAssembly.toolset.fallbackUsed,
            ...(glimmerAssembly.toolset.fallbackReason ? { toolsFallbackReason: glimmerAssembly.toolset.fallbackReason } : {}),
            stats: glimmerAssembly.stats,
          },
        }
      : undefined;

    // strut's tools (src/agent-tools.ts): the registry steps granted, on TOP
    // of the (filtered) built-ins — explicitly requested, so not subject to
    // toolFilter — those in `approve` proposals; the MCP servers join once
    // the turn is under way (`granted.connect`, below).
    let stoppedBy: string | undefined;
    const granted = await grantTools(effectiveGrantCfg, ctx, { maxChars: () => resultCap, onStop: (name) => void (stoppedBy ??= name) });
    const toolCtx = granted.toolCtx;
    Object.assign(tools, granted.tools);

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
        ? schemaAnswerTool(cfg.schema, { tool, jsonSchema })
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
    const calls: ToolCalls = { n: 0 };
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
      // A recorded call names Anthropic's own editor as the one every other provider gets (src/model-calls.ts).
      ...(textEditorTool && ctx?.calls ? { recordAs: { str_replace_based_edit_tool: editorTool } } : {}),
    });
    const model: any = resolved.model;
    // What a failure names (`streamError`): the model, and the gateway when
    // the call went through one.
    const modelLabel = `${resolved.name}${resolved.routed ? " through the gateway" : ""}`;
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
    // A job this turn starts runs on the model the turn runs on (job/start).
    // Tinker models always run at high reasoning effort (Qwen4 rejects medium).
    const effectiveReasoning = resolved.provider === "tinker" ? "high" : cfg.reasoning;
    const publishedInStep: Array<{ name: string; version: string }> = [];
    let sincePublishUsage: TokenUsage = emptyUsage();
    let sincePublishCost = 0;
    if (toolCtx) {
      toolCtx.turnModel = resolved.name;
      toolCtx.turnReasoning = effectiveReasoning;
      toolCtx.onWorkflowPublished = (published) => publishedInStep.push(published);
    }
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
          { role: "user", content: effectivePrompt },
          { role: "assistant", content: [{ type: "tool-call", toolCallId: id, toolName: "final_answer", input: cfg.reply }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: id, toolName: "final_answer", output: { type: "json", value: cfg.reply } }] },
        ];
        const usage = emptyUsage();
        let out: Record<string, unknown> = { result: JSON.stringify(cfg.reply), object: cfg.reply, steps: 0, usage, cost: 0, ...(glimmerMeta ?? {}) };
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
              exchange: exchangeOf(cfg.message ?? cfg.prompt, cfg.reply),
              provider: resolved.provider,
              model: resolved.name,
              routed: resolved.routed,
              usage,
              cost: 0,
              scripted: true as const,
            },
          });
          out = { ...out, session: { id: session.id, turn: line.turn, offset: line.offset } };
        }
        const wrappedReply = withUsage(withMessages(out, turn), { modelCalls: 0, usage, cost: 0 });
        return glimmerAssembly?.accessed.length ? withAccessedNodes(wrappedReply, glimmerAssembly.accessed) : wrappedReply;
      } finally {
        session?.release();
      }
    }
    let closeMcp: (() => Promise<void>) | undefined;
    // Abort any in-flight LLM stream the moment the run starts cancelling,
    // rather than waiting for the active model call to finish (same polling
    // idiom as bash / exec / git steps).
    const cancelAc = ctx?.control ? new AbortController() : undefined;
    const unwatchCancel = ctx?.control
      ? (() => {
          const control = ctx.control;
          if (control.state === "cancelling") cancelAc!.abort();
          const timer = setInterval(() => {
            if (control.state === "cancelling") cancelAc!.abort();
          }, 100);
          timer.unref?.();
          return () => clearInterval(timer);
        })()
      : undefined;
    const abortSignal = cancelAc?.signal;
    // What the loop spent, banked step by step (below): out here so a turn
    // that FAILS still reports it — the error carries it (`withUsage`) and
    // the runner puts it on the `step.error`, so the run's totals, and the
    // budget of its job, count the calls made before a gateway or a
    // provider stopped it.
    const bankedSteps: any[] = [];
    let bankedUsage = emptyUsage();
    let bankedCost = 0;
    // The tokens spent so far, after each model call: the job's feed keeps
    // them for a live card, and never posts them to its host (jobs.ts
    // `FEED_ONLY_KINDS`).
    const notifyUsage = () => {
      const notify = (ctx?.services as { jobs?: { notify?: (job: string, u: Record<string, unknown>) => void } } | undefined)?.jobs?.notify;
      if (!ctx?.job || !notify) return;
      notify(ctx.job, {
        kind: "usage",
        ...(ctx.runId ? { runId: ctx.runId } : {}),
        id: `${ctx.runId ?? ""}:${ctx.path ?? "agent"}`,
        detail: { ...bankedUsage },
      });
    };
    /** Drops the turn's records (`ctx.records`) once it has any: a turn that
     *  ended — answered, failed or cancelled — is never continued. */
    let dropRecords: (() => Promise<void>) | undefined;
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
      // The MCP servers: the caller's (`ctx.mcp`), then the registered ones
      // granted (`agentTools: [mcp/linear/*]`), after everything else, masked
      // and a run event per call like any tool (src/agent-tools.ts).
      const mcp = await granted.connect({ taken: Object.keys(tools), secretValues, calls });
      closeMcp = mcp.close;
      Object.assign(tools, mcp.tools);
      // Every tool is in now: on a job's turn, the checklist the person sees
      // (trackChecklist) — its notes go in below, after the message and when
      // the agent has gone quiet.
      const checklist = trackChecklist(tools, ctx);
      // A turn a restart cut off goes on from what it banked in its records
      // (`bankedTurn`, above). A sub-agent's turn is its parent's tool call:
      // the parent's record names it, and it banks nothing of its own.
      const records = typeof ctx?.emit === "function" && ctx.path && !ctx.agentTool ? ctx.records : undefined;
      const resumed = records ? bankedTurn(ctx!.journal, await records.read(), ctx!.path, session?.messages.length ?? 0) : undefined;
      const turnId = resumed?.start.id ?? randomUUID();
      /** One record of this turn. */
      const bank = async (record: Record<string, unknown>): Promise<void> => {
        await records?.append(record);
      };
      if (records) dropRecords = () => records.drop();
      // Each call is banked as it starts, before it runs, under the model
      // step it belongs to: what a resume names when the cut falls inside
      // that step.
      if (records) {
        for (const [name, t] of Object.entries(tools)) {
          const run = t?.execute;
          if (name === "final_answer" || typeof run !== "function") continue;
          t.execute = async (input: unknown, opts: { toolCallId?: string } | undefined) => {
            await bank({ call: bankedSteps.length + 1, tool: name, input });
            return run(input, opts);
          };
        }
      }
      // Steps that completed BEFORE a mid-stream failure are unreachable through
      // the stream's result promises — `steps`, `responseMessages`, `usage` and
      // `text` all reject with the stream error — so the only way to keep that
      // work is to bank each step as it finishes. Cumulative across resume
      // attempts, which is exactly what a continuation needs to replay.
      const bankedMessages: any[] = [];
      /** How much of `bankedMessages` is in the turn's records. */
      let inLog = 0;
      // The context after the latest model call: what it read plus what it wrote.
      let contextUsed = 0;
      // When the turn's latest completed model call started (ISO): Anthropic
      // measures prompt-cache TTL from request start, not turn end.
      let pendingCallAt: string | undefined;
      let lastModelCallAt: string | undefined;
      // Shared by the main loop and the premature-stop nudge continuation.
      // Banks the step in the turn's records too: the SDK awaits this before its
      // next model call, so a step is on record before the next one starts.
      const onStepEnd = (sf: any): Promise<void> => {
        if (pendingCallAt) lastModelCallAt = pendingCallAt;
        bankedSteps.push(sf);
        // Per-step in v7 (v6 made these cumulative, so banking them duplicated history).
        bankedMessages.push(...((sf.response?.messages ?? []) as any[]));
        const stepUsage = usageFromResult(sf.usage, sf.providerMetadata);
        const stepCostVal = stepCost(sf);
        bankedUsage = addUsage(bankedUsage, stepUsage);
        bankedCost += stepCostVal;
        sincePublishUsage = addUsage(sincePublishUsage, stepUsage);
        sincePublishCost += stepCostVal;
        notifyUsage();
        let metricsSaved: Promise<void> = Promise.resolve();
        if (publishedInStep.length > 0) {
          const targets = publishedInStep.splice(0, publishedInStep.length);
          const metrics = { costUsd: sincePublishCost, usage: sincePublishUsage };
          sincePublishUsage = emptyUsage();
          sincePublishCost = 0;
          const authoring = (ctx?.services as { authoring?: { recordWorkflowBuildMetrics?: (name: string, version: string, m: { costUsd?: number; usage?: TokenUsage }) => Promise<void> } } | undefined)?.authoring;
          if (authoring?.recordWorkflowBuildMetrics) {
            metricsSaved = Promise.all(
              targets.map((t) =>
                authoring.recordWorkflowBuildMetrics!(t.name, t.version, metrics).catch((err: unknown) =>
                  console.warn(`[agent] could not record workflow build metrics for ${t.name}@${t.version}:`, err),
                ),
              ),
            ).then(() => {});
          }
        }
        contextUsed = stepUsage.inputTokens + stepUsage.cacheReadTokens + stepUsage.cacheWriteTokens + stepUsage.outputTokens;
        const saved = bank({
          step: bankedSteps.length,
          // The step's messages, and any note the loop put in before them.
          messages: bankedMessages.slice(inLog),
          steps: bankedSteps.length,
          usage: bankedUsage,
          cost: bankedCost,
          context: contextUsed,
          calls: calls.n,
          compactions,
          ...(compactedAt !== undefined ? { compactedAt } : {}),
          ...(stoppedBy !== undefined ? { stopped: stoppedBy } : {}),
        }).catch((err: unknown) => console.warn(`[agent] could not bank step ${bankedSteps.length} in the turn's records:`, err));
        inLog = bankedMessages.length;
        // A length finish means the generation was TRUNCATED at the output
        // cap — a cut-off tool call never executes, so the loop dies with no
        // error. Make the cause loud instead of silent.
        if (sf.finishReason === "length") {
          console.warn(
            `[agent] TRUNCATED: generation hit maxOutputTokens=${maxOutputTokens} (finish=length, out:${sf.usage?.outputTokens ?? "?"}). A cut-off tool call never executed. Raise STRUT_MAX_OUTPUT_TOKENS or split the write.`,
          );
        }
        for (const c of Array.isArray(sf.content) ? sf.content : []) {
          if (c.type === "tool-call" && c.toolName !== "final_answer") {
            console.log("[agent] TOOL CALL:", c.toolName, ":", JSON.stringify(c.input));
          }
        }
        return Promise.all([saved, metricsSaved]).then(() => {});
      };
      // Cooperative boundary BETWEEN tool calls (RUN_CONTROL_SPEC §4) — the
      // single highest-value checkpoint in long agent sessions: a pause parks
      // before the next LLM call starts (the in-flight one finishes and is
      // journaled); a cancel stops the session here. `ctx.control` is the
      // runner's unit-scoped view, so a parked agent counts as quiesced.
      const prepareStep = async ({ steps: soFar }: { steps: any[] }) => {
        await ctx?.control?.checkpoint();
        pendingCallAt = new Date().toISOString();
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
      // code. Stamped told once the turn commits. A line the prompt already
      // carries — a wake on that decision (src/wake.ts) — is not said twice.
      const toTell = session ? await proposalsOf(ctx?.services)?.unreported(session.id).catch(() => []) ?? [] : [];
      const told = proposalResultLines(toTell).filter((l) => !cfg.prompt.includes(l));
      const preamble = [filesInReach ? buildPreamble(cwd) : "", ...told].filter(Boolean).join("\n");
      const startTime = Date.now();
      // STREAM, don't generate: a long drafting turn (multi-minute, many
      // thousands of output tokens) produces zero bytes on a non-streaming
      // connection until it completes, and intermediaries sever it as idle —
      // seen live as "other side closed" at ~3min, killing whole runs.
      // Streaming keeps bytes flowing; we drain the stream and then await the
      // aggregate fields, which have the same shapes generate() returned.
      // A continued turn sends the text its first request sent: the cwd and
      // the proposals told have moved on since.
      const basePrompt = resumed ? resumed.start.prompt : preamble ? `${preamble}\n\n${effectivePrompt}` : effectivePrompt;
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
      const carry = carriedTexts(cfg.carry);
      const conversation = (): any[] =>
        compactedAt === undefined ? [...prior, ...lead, task, ...bankedMessages] : bankedMessages.slice(compactedAt);
      /** Where the thread's next turn starts replaying, when this turn moved it. */
      const replayFrom = (): number | undefined => {
        if (!session) return undefined;
        const offset = session.messages.length;
        if (compactedAt !== undefined) return offset + lead.length + 1 + compactedAt;
        return lead.length ? offset : undefined;
      };
      /** The tags of what this turn's last compaction left in the thread's
       *  replay: `carry` as the compaction message has it, or, after one at
       *  open, the prompt that follows. Read off the messages, so a turn a
       *  restart cut off says what it really sent. */
      const carried = (): Record<string, string> | undefined => {
        const at = compactedAt !== undefined ? [bankedMessages[compactedAt]?.content] : lead.length ? [lead[lead.length - 1].content, basePrompt] : [];
        const held = at.filter((t): t is string => typeof t === "string");
        const has = (text: string) => held.some((t) => t.includes(text));
        return turnTags(Object.assign({}, ...carry.filter((c) => has(c.text) || (compactedAt === undefined && c.rest && has(c.rest))).map((c) => c.tags)));
      };
      let compactions = 0;

      /** Fold the conversation into the model's own summary and put the
       *  boundary in: at open the thread is summarized and the summary leads
       *  this turn; between steps the whole request so far is, and the request
       *  begins at the summary from then on. What the caller carries over
       *  (`carry`) follows the summary: its only copy goes with the messages
       *  before it, unless the prompt still to come has it (`rest`: what of it that prompt has not). The summarizer runs under the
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
          const callAt = new Date().toISOString();
          const got = await summarize({
            streamText,
            model,
            system: instructions,
            tools,
            ...callSettings,
            messages: before,
            retain: cfg.retain ?? AGENT_RETAIN,
            ...(abortSignal ? { abortSignal } : {}),
          });
          lastModelCallAt = callAt;
          bankedUsage = addUsage(bankedUsage, got.usage);
          bankedCost += costOf(got.usage);
          notifyUsage();
          if (got.summary === undefined) throw new Error(`the summary ended with finishReason "${got.finishReason}"`);
          const text = compactionMessage(got.summary, { messages: before.length, tokens });
          const kept = where === "step" ? carry.map((c) => c.text) : carry.filter((c) => !basePrompt.includes(c.text)).flatMap((c) => c.rest ?? c.text).filter(Boolean);
          const message = { role: "user" as const, content: [text, ...kept, ...(preamble ? [preamble] : [])].join("\n\n") };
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
          if (ctx?.control?.state === "cancelling") await ctx.control.checkpoint();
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
      if (!resumed && session && lastTurn?.context && overMark({ used: lastTurn.context.used, limit: resolved.contextLimit }, compactAt)) {
        await compact("open", lastTurn.context.used);
      }

      if (resumed) {
        // A turn a restart cut off: its record as banked — the compaction at
        // open, everything up to its last finished step — and its totals,
        // then one note of what the model cannot see for itself. The request
        // is the one the cut turn would have sent next, byte for byte, with
        // the note after it: nothing already sent changes, and the step the
        // cut fell in was never sent back to the model.
        lead.push(...(resumed.start.lead as any[]));
        if (lead.length) prior = [];
        bankedMessages.push(...(resumed.messages as any[]));
        const last = resumed.last;
        if (last) {
          bankedSteps.push(...Array.from({ length: last.steps }, () => ({})));
          bankedUsage = last.usage;
          bankedCost = last.cost;
          contextUsed = last.context;
          // A call made again gets the number the cut one had: job_start
          // finds the job it started under it (`launchOnce`).
          calls.n = last.calls;
          compactions = last.compactions;
          compactedAt = last.compactedAt;
          stoppedBy = last.stopped;
        }
        inLog = bankedMessages.length;
        if (last || resumed.cut.length) bankedMessages.push({ role: "user", content: restartNote(resumed.cut) });
        console.warn(
          `[agent] continuing a turn a restart cut off at ${ctx!.path}: ${last?.steps ?? 0} step(s) banked, ${resumed.cut.length} call(s) in flight.`,
        );
      } else {
        // The checklist's first note (trackChecklist): right after the turn's
        // message, the last thing the model reads before it starts.
        if (checklist) bankedMessages.push({ role: "user", content: checklist.first });
        if (records) {
          // Whatever an earlier turn at this path left (one "re-run from
          // here" dropped the marker of) goes first; then the marker in the
          // run log, which a resume must find for these records to count.
          await records.drop();
          await bank({
            start: {
              id: turnId,
              thread: session?.messages.length ?? 0,
              lead: [...lead],
              prompt: basePrompt,
              messages: [...bankedMessages],
              told: toTell.map((p) => p.id),
            },
          });
          const emit = ctx!.emit as unknown as (e: Record<string, unknown>) => Promise<void>;
          await emit({ type: "step.end", path: `${ctx!.path}#turn/0`, output: { id: turnId } });
        }
        inLog = bankedMessages.length;
      }

      // Streaming keeps the socket alive but cannot make it immortal: the body
      // can still die mid-flight, and when it does the SDK's result promises all
      // reject, so an unguarded read throws away every tool call the session
      // already made. Resume instead — replay the banked conversation and let the
      // model carry on. Only connection faults qualify; see isTransientStreamError.
      // Off, the reply's start alone (`startsOnly`), on the turn's own step:
      // a sub-agent's reply is its parent's tool call.
      const replyTap =
        ctx?.path && typeof ctx.emit === "function" && (cfg.stream || !ctx.agentTool)
          ? createReplyTap({
              emit: ctx.emit as unknown as (e: Record<string, unknown>) => Promise<void>,
              path: ctx.path,
              mode: useSchema ? "schema" : cfg.finalAnswer ? "none" : "text",
              parsePartialJson: parsePartialJson as any,
              ...(cfg.stream ? {} : { startsOnly: true }),
            })
          : undefined;
      let streamErrorContinuations = 0;
      let res!: { text: any };
      for (;;) {
        // A continued turn a tool had ended goes straight to its answer turn:
        // the tool loop would ask again.
        if (stoppedBy) {
          res = { text: "" };
          break;
        }
        // Budget already spent by banked steps must not be handed out again.
        const remaining = Math.max(1, cfg.maxSteps - bankedSteps.length);
        let attempt: Awaited<ReturnType<ReturnType<typeof makeRunner>["stream"]>>;
        try {
          attempt = await makeRunner(remaining).stream({
            messages: conversation() as any,
            ...(abortSignal ? { abortSignal } : {}),
          });
        } catch (e) {
          if (ctx?.control?.state === "cancelling") await ctx.control.checkpoint();
          throw e;
        }
        const failure = await streamFailure(attempt, replyTap);
        if (ctx?.control?.state === "cancelling") await ctx.control.checkpoint();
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
            throw streamError(failure, bankedSteps.length, modelLabel);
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
        if (ctx?.control?.state === "cancelling") await ctx.control.checkpoint();
        if (failure === undefined) return;
        throw isTransientStreamError(failure) ? failure : streamError(failure, bankedSteps.length, modelLabel);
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
        // Never commit a cancelled turn to the session store.
        if (ctx?.control?.state === "cancelling") await ctx.control.checkpoint();
        const turn = [{ role: "system", content: system }, ...lead, task, ...messages];
        if (compactions) out = { ...out, compactions };
        if (stoppedBy) out = { ...out, stopped: { tool: stoppedBy } };
        if (contextUsed) out = { ...out, context: { used: contextUsed, limit: resolved.contextLimit } };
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
              exchange: exchangeOf(cfg.message ?? cfg.prompt, out["object"] ?? out["result"]),
              provider: resolved.provider,
              model: resolved.name,
              routed: resolved.routed,
              usage: out["usage"],
              cost: out["cost"] as number,
              ...(contextUsed ? { context: { used: contextUsed, limit: resolved.contextLimit } } : {}),
              ...(lastModelCallAt ? { cacheAt: lastModelCallAt } : {}),
              ...(from !== undefined ? { replayFrom: from } : {}),
              ...(carried() ? { carried: carried() } : {}),
            },
          });
          // `keptSystem`: the thread ran on its first turn's prompt and this
          // step was handed another. What a step rendered into THIS turn's
          // `system` the model never read, so the run does not observe those
          // pages (`subjectsOfRun`, src/verify.ts).
          out = { ...out, session: { id: session.id, turn: line.turn, offset: line.offset, ...(session.system != null && session.system !== cfg.system ? { keptSystem: true as const } : {}) } };
          // What the task told: a continued turn's, the first request's.
          const toldIds = resumed ? resumed.start.told : toTell.map((p) => p.id);
          if (toldIds.length) await proposalsOf(ctx?.services)?.markReported(toldIds).catch(() => {});
        }
        const spent = { modelCalls: out["steps"] as number, usage: out["usage"] as TokenUsage, cost: out["cost"] as number };
        const finalOut = { ...(cfg.returnMessages ? { ...out, messages: turn } : out), ...(glimmerMeta ?? {}) };
        const wrapped = withUsage(withMessages(finalOut, turn), spent);
        return glimmerAssembly?.accessed.length ? withAccessedNodes(wrapped, glimmerAssembly.accessed) : wrapped;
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
      /** The forced turn wrote an object that would not parse (schema mode). */
      let brokenObject = false;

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
        const callAt = new Date().toISOString();
        const forced = streamText({
          model,
          // The loop's own system prompt, as the loop sends it.
          system: instructions,
          tools: stripExecute(tools),
          ...callSettings,
          ...(abortSignal ? { abortSignal } : {}),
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
        lastModelCallAt = callAt;
        const forcedSteps = await forced.steps;
        const fu = usageFromSteps(forcedSteps);
        usage = addUsage(usage, fu);
        cost += stepsCost(forcedSteps);
        if (((await forced.toolCalls) as unknown[]).length) {
          // A tool call despite the instruction: it ran nothing and answers
          // nothing, and it is not recorded — a call without its result in
          // the session store would fail the thread's next request.
          console.warn("[agent] the forced final-answer turn called a tool instead of answering; nothing to salvage.");
          noteText(forcedSteps); // keep any prose it wrote for the schema-mode salvage
          return undefined;
        }
        // The record keeps this turn too.
        bankedMessages.push(forcedPrompt, ...((((await forced.response) as any)?.messages ?? []) as any[]));
        // Schema mode reads the parsed object; a refusal under the output
        // grammar yields no object and `output` REJECTS (NoObjectGeneratedError)
        // — that is "the forced turn produced no object", the salvage condition,
        // not a transport fault (those already threw from `drain` above), so
        // catch it rather than fail the step here.
        let got: unknown;
        if (useSchema) {
          try {
            got = await (forced as any).output;
          } catch {
            got = undefined;
            // Half an object (cut off at max_tokens) also rejects. That is a
            // broken answer, not words for a person: no salvage, the hard
            // failure stands.
            if (/^\s*(```\w*\s*)?[{[]/.test((await forced.text) ?? "")) brokenObject = true;
          }
        } else {
          got = ((await forced.text) ?? "").trim();
        }
        // No answer this turn — its text is the model's own prose (often a
        // refusal). Keep it as the last text so the schema-mode salvage relays
        // the model's actual final words, not an earlier narration.
        if (!brokenObject && (got === undefined || got === "")) noteText(forcedSteps);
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
        let nudged: Awaited<ReturnType<typeof nudger.stream>>;
        try {
          nudged = await nudger.stream({
            messages: conversation() as any,
            ...(abortSignal ? { abortSignal } : {}),
          });
        } catch (e) {
          if (ctx?.control?.state === "cancelling") await ctx.control.checkpoint();
          throw e;
        }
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
          // The loop AND the forced turn both ended without the object. If the
          // model nonetheless SAID something — a refusal ("I can't help with
          // that"), or a stray narration — relay it as the answer instead of
          // failing the whole run with the words lost: free-text mode (below)
          // already does this, and schema mode used to leave the person an
          // opaque engine error where free-text mode shows the model's reply.
          // The text goes into the schema's answer-like string field; other
          // required fields get minimal valid values (answerFromText). We keep
          // the hard failure when there is no model text to relay (a
          // genuinely empty response), when the forced turn's object was cut
          // off, or when no reply-named field can hold the text.
          const salvaged = lastText && !brokenObject ? answerFromText(cfg.schema, lastText) : undefined;
          if (salvaged === undefined) {
            throw new Error(
              `agent: no structured answer after ${stepsUsed} step(s): the model never called final_answer, and the forced turn produced none` +
                (brokenObject
                  ? " — its object did not parse (cut off?)"
                  : lastText
                    ? ` — its last text did not fit the schema: ${lastText.slice(0, 300)}`
                    : ""),
            );
          }
          console.warn(
            `[agent] no final_answer and no forced object; relaying the model's last text as the structured answer (${lastText.length} chars).`,
          );
          console.log(`[agent] completed in ${Date.now() - startTime}ms (${stepsUsed} steps, structured, recovered from text)`);
          return await finish({ result: JSON.stringify(salvaged), object: salvaged, steps: stepsUsed, usage, cost, recoveredFromText: true });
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
      // A cancel ends the stream before a running tool does: wait for it, so
      // its report (a killed command's "Command cancelled") is on the record
      // before the step's end, and its MCP server is not closed under it.
      await settleTools(calls);
      unwatchCancel?.();
      session?.release();
      await closeMcp?.();
      // The turn is over, answered or not: its `step.end` (or its failure)
      // is the record now, and nothing continues it.
      await dropRecords?.().catch((err: unknown) => console.warn("[agent] could not drop the turn's records:", err));
    }
  },
});
export default agentStep;
