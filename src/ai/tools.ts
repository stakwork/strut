import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { tool, type ToolSet } from "ai";
import { runWorkflow } from "../runner.js";
import { AiDeps, GRAPH_WALK_TOOL_ENABLED, graphConventions } from "./prompts.js";
import { lsSteps, searchSteps, readStepSource } from "./stepHelpers.js";
import { stepSchemas } from "./schemaHelpers.js";
import { runStep, runStepId, cassettePath } from "../run-step.js";
import { stepHashesFor } from "../closure.js";
import { mergeClaimSpecs, toSubjectRef, type ClaimActor } from "../claims-authoring.js";
import { checkSpecSchema, claimsArgSchema, subjectSchema } from "../claims-schemas.js";
import { claimsBlockOf, workflowDisabled, type PublishOptions } from "../workspace.js";
import { automationDraftSchema, automationInputSchema, triggerSchema } from "../automations.js";
import { ledgerIsEmpty, subjectsOfFlow } from "../ledger.js";
import { generateRunId, stepRunKey } from "../store.js";
import { formatValidationErrors, validateWorkflowYaml } from "../validate.js";
import { modelEvaluate } from "../evaluate.js";
import { resolveEvaluationModel } from "../llm.js";
import { graphWalkTool } from "./walk-tool.js";
import { pinnedTo } from "../graph/scope.js";
import type { GraphBackend } from "../graph/backend.js";
import { secretLikeProperty, validateRequestedSchema } from "./elicitation.js";
import { isValidSecretName } from "../secret-store.js";
import { DOCUMENT_TOOLS, capToolOutput, toolResultMaxCharsFromEnv } from "../chat-store.js";
import { listPeerWorkflows, readPeerWorkflow, runOnPeer } from "../peers.js";
import { fileScopeOf, fileToken } from "../auth.js";
import type { ArtifactRef } from "../artifact-refs.js";
// The shared authoring core — the same mechanism the meta/* steps' capability
// sits on (see authoring.ts): publish checks + strict load-verification, and
// the run-history reads. The chat tools layer their own policy on top (no
// ownership gating — this surface is human-supervised).
import {
  AI_PUBLISHER,
  DEFAULT_WORKFLOW_LIST_LIMIT,
  applyEdits,
  coerceJsonArg,
  listRunSummaries,
  listWorkflowEntries,
  publishNewStep,
  publishStepVersion,
  readRun,
  readWorkflow,
  searchRunEvents,
  seededNote,
} from "../authoring.js";
import { bootEnv } from "../env.js";
import { pathInside } from "../links.js";
// The agent step's own plumbing, reused whole (plans/apps.md §8): the
// registry-steps-as-tools builder that hands the builder the app/* steps by
// name, and the text editor's pure handler.
import { buildRegistryTools, expandAgentTools, textEditIn, type TextEditInput } from "../steps/core/agent.js";

/** The builder's fixed registry grants: the app/* steps as named tools
 *  (plans/apps.md §8) — app_list, app_get, app_init, app_checkout,
 *  app_build, app_publish — and the package STORE's reads
 *  (plans/marketplace.md §7, §8): `package_search`, `package_get` (a
 *  package's page) and `package_concepts` (the Concept tree), through
 *  `buildRegistryTools`, no wrapper. By name, never `package/*`: a later
 *  write in that namespace (an install) is a person's, not the builder's. */
export const BUILDER_REGISTRY_TOOLS: readonly string[] = ["app/*", "package/search", "package/get", "package/concepts"];

/** The app/* steps that run only as an accepted proposal (`app/grant`,
 *  `app/make-public`): the chat has no proposals, so it never gets them —
 *  the builder JOB and the assistant ask for them. */
const PROPOSAL_ONLY_APP_STEPS = new Set(["app/grant", "app/make-public"]);

/** The step behind the builder's `graph_get` tool. */
const GRAPH_GET_STEP = "graph/graph-get";

/** What run_workflow tells the model about a run that outlives the wait
 *  window — the chat's wording; the MCP door passes its own
 *  (`deps.detach.hint`, src/ai/mcp.ts). Read after "… continues in the
 *  background —". */
const CHAT_DETACH_HINT =
  "when it finishes, a [run-notification] user message starts your next turn with the outcome. Do NOT poll get_run in a loop while waiting; finish your turn normally (note anything you'll need when the result arrives).";

/** The most get_run's `wait` may hold a call: under a typical client's
 *  60 s request timeout. */
export const MAX_RUN_WAIT_MS = 55_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A strut-relative artifact link (`/artifacts/<runId>/…`,
 *  `/jobs/<id>/files/…`) made absolute for a caller outside the UI, with the
 *  scope's read token (`?t=`, auth.ts) — the key never rides in a link.
 *  Anything else (an external URL, inline content) is left alone. */
export function publicRef(ref: ArtifactRef, base: string): ArtifactRef {
  if (!ref.url?.startsWith("/")) return ref;
  const scope = fileScopeOf(ref.url);
  const token = scope ? fileToken(scope) : undefined;
  return { ...ref, url: `${base}${ref.url}${token ? `?t=${token}` : ""}` };
}

// ── Run control ────────────────────────────────────────────────────────────

type RunControlAction = "cancel" | "pause" | "resume";
type ControlRun = NonNullable<AiDeps["controlRun"]>;

function runControlTool(controlRun: ControlRun, action: RunControlAction, description: string) {
  return tool({
    description,
    inputSchema: z.object({
      name: z.string().describe("Workflow name"),
      runId: z.string().describe("Run id (from run_workflow's response or list_runs)"),
    }),
    execute: async ({ name, runId }) => controlRun(name, runId, action),
  });
}

function cancelRunTool(controlRun: ControlRun, description: string) {
  return tool({
    description,
    inputSchema: z.object({
      name: z.string().describe("Workflow name"),
      runId: z.string().describe("Run id (from run_workflow's response or list_runs)"),
      force: z
        .boolean()
        .optional()
        .describe("Also abandon any step still executing — for a run stuck `cancelling` because a step never returns. The step's code is not killed. Default false."),
    }),
    execute: async ({ name, runId, force }) => controlRun(name, runId, "cancel", force === true),
  });
}

/** What resume_run says on a durable resume: the same words as the HTTP
 *  route, run notification included. */
export const RESUME_RUN_DESCRIPTION =
  "Resume a run. A run you PAUSED continues where it parked. A run that FAILED, was cancelled, or was cut off by a restart is HEALED: it runs again under the same id, replaying every step that succeeded (no cost, no side effects) and running the rest. By default it runs on the workflow's ACTIVE version, so a fix you just published reaches it: steps that changed since the run started re-run, with everything downstream of them (the result lists them as `changed`). `version` picks another (\"v4\"), or \"run\" for the version the run started on. `from: \"<step path>\"` (a path from get_run, e.g. \"wf/result\") re-runs from that step even where it succeeded — also on a successful run. The run continues in the background; check it with get_run.";

const resumeRunTool = (resume: NonNullable<AiDeps["resumeRun"]>) =>
  tool({
    description: RESUME_RUN_DESCRIPTION,
    inputSchema: z.object({
      name: z.string().describe("Workflow name"),
      runId: z.string().describe("Run id (from run_workflow's response or list_runs)"),
      from: z.string().optional().describe('A step path to re-run from (e.g. "wf/result"), even where it succeeded.'),
      version: z
        .string()
        .optional()
        .describe('"active" (default), a version label ("v4"), or "run" — the version the run started on.'),
    }),
    execute: async ({ name, runId, from, version }) =>
      resume(name, runId, {
        ...(from ? { from } : {}),
        ...(version === "run" ? {} : { version: version || "active" }),
      }),
  });

function runControlTools(controlRun: ControlRun, resume?: AiDeps["resumeRun"]) {
  return {
    cancel_run: cancelRunTool(
      controlRun,
      "Cancel a run that is LIVE in this process — e.g. a detached run_workflow you launched with the wrong input, or one you want to stop after seeing partial output in get_run. Cancellation is cooperative: the run stops at its next step boundary and finalizes as cancelled (a [run-notification] follows for chat-launched runs). A run that already finished reports its terminal status instead. If a run stays `cancelling` because a step is stuck and never returns, call again with force: true to abandon that step and finalize the run now.",
    ),
    pause_run: runControlTool(
      controlRun,
      "pause",
      "Pause a LIVE run at its next step boundary (in-flight steps finish; no new ones start) so you or the user can inspect it with get_run before deciding to resume_run or cancel_run. Only live runs can be paused.",
    ),
    resume_run: resume
      ? resumeRunTool(resume)
      : runControlTool(
          controlRun,
          "resume",
          "Resume a run you paused with pause_run (in-memory; the run continues from where it parked). For a run cut off by a crash/restart, tell the user to use the UI's durable resume instead.",
        ),
  };
}

// ── Elicitation ────────────────────────────────────────────────────────────
//
// The builder asks the user (plans/elicitation.md). Each tool records the
// open question on the chat and RETURNS AT ONCE; the agent's stopWhen ends
// the turn on the call, and the answer arrives as the next turn's
// `[elicitation-response]` user message — no dangling tool call, nothing to
// hold a connection open on. A secret is never a form (ACP: MUST NOT): the
// server builds a link to its own secret page, and the model, transcript,
// events and callback carry the NAME only.

function elicitationTools(deps: AiDeps) {
  const open = deps.openElicitation!;
  const ENDS = "Your turn ends here — write nothing more. The answer arrives as the next message.";
  return {
    ask_user: tool({
      description:
        "Ask the user a STRUCTURED question you cannot proceed without: a choice, yes/no, a number, a short text, a multi-select. `requestedSchema` is a FLAT object of primitives (string with optional enum | oneOf [{ const, title }] | minLength | maxLength | pattern | format email|uri|date|date-time; number | integer with minimum | maximum; boolean; array whose items carry enum | anyOf, with minItems | maxItems; each with title | description | default) — nested objects are refused. YOUR TURN ENDS AT THIS CALL. The answer arrives as the next message: \"[elicitation-response] <elicitationId> accept\" + the content as JSON — a select always offers the user an \"Other\" text box, so a value outside your options is their own answer; use it as written — or decline (the user chose not to answer: never pick an option for them; say what you need in one line and stop, and don't ask this form again) / cancel (dismissed; asking later is fine). NEVER collect a password, API key, token or any credential this way — call request_secret.",
      inputSchema: z.object({
        message: z.string().describe("The question, shown above the form."),
        requestedSchema: z
          .object({
            type: z.literal("object"),
            properties: z
              .record(z.string(), z.any())
              .describe("field name → its primitive schema (see the tool description)"),
            required: z.array(z.string()).optional().describe("Names of the fields the user must fill."),
          })
          .describe("ACP's restricted flat subset — no nested objects."),
      }),
      execute: async ({ message, requestedSchema }, { toolCallId }) => {
        let schema;
        try {
          schema = validateRequestedSchema(coerceJsonArg(requestedSchema));
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
        const secretish = secretLikeProperty(schema);
        if (secretish) {
          return {
            error: `"${secretish}" looks like a credential. Never collect a secret with ask_user — call request_secret({ name, reason }) instead; the user types it into a page that writes the secret store, and you never see it.`,
          };
        }
        const r = await open({ mode: "form", message, requestedSchema: schema, toolCallId });
        return { elicitationId: r.elicitationId, status: "asked", ...(r.replaced ? { replaced: r.replaced } : {}), note: ENDS };
      },
    }),

    request_secret: tool({
      description:
        "Ask the user to add a secret by NAME through a page on the strut server that writes the secret store directly — you never see the value, and it never enters this chat. Call list_secrets first; request a name only when it is missing (or must be replaced). YOUR TURN ENDS AT THIS CALL, like ask_user. The next message says \"secret NAME stored\" (then read it in a step via ctx.services.secrets.get(\"NAME\")) or that the user declined.",
      inputSchema: z.object({
        name: z.string().describe("The secret-store NAME, e.g. SLACK_BOT_TOKEN — letters, digits, underscore."),
        reason: z.string().describe("Why the workflow needs it, shown to the user — one sentence."),
      }),
      execute: async ({ name, reason }, { toolCallId }) => {
        if (!deps.secrets) {
          return {
            error: "This deployment's secrets are managed outside the strut server (an injected capability), so there is no page to collect one. Tell the user which NAME to add where their deployment keeps secrets.",
          };
        }
        if (!isValidSecretName(name)) {
          return { error: `invalid secret name "${name}" — use letters, digits, underscore (not starting with a digit)` };
        }
        const exists = (await deps.secrets.list()).some((s) => s.name === name);
        const r = await open({ mode: "url", message: reason, name, exists, toolCallId });
        return {
          elicitationId: r.elicitationId,
          status: "asked",
          name,
          exists,
          ...(r.url ? { url: r.url } : {}),
          ...(r.replaced ? { replaced: r.replaced } : {}),
          note: "Your turn ends here — write nothing more. The next message says whether the secret was stored.",
        };
      },
    }),
  };
}

// ── Tools ──────────────────────────────────────────────────────────────────

/**
 * Cap every tool's result where it is made (`capToolOutput`), through
 * `toModelOutput` — the SDK's hook for what the model reads, which is also
 * what the step's response messages (and so `messages.jsonl`) carry. The
 * model sees the capped result in the turn that ran the tool, and every
 * later turn replays those same bytes: history is never rewritten. The
 * tool's own output — the `tool-output` event, the flyout's live view — is
 * untouched. Provider-executed tools (no `execute`) are the provider's.
 * A DOCUMENT read (`DOCUMENT_TOOLS`: get_workflow, get_step — what the
 * builder edits from) gets `documentMaxChars`, the window's headroom with no
 * env ceiling, so a 50k workflow is read whole; everything else gets
 * `maxChars`. `0` leaves that group uncapped.
 */
export function capToolResults(
  tools: ToolSet,
  maxChars = toolResultMaxCharsFromEnv(),
  documentMaxChars = maxChars,
): ToolSet {
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools) as [string, any][]) {
    const cap = DOCUMENT_TOOLS.has(name) ? documentMaxChars : maxChars;
    if (!t.execute || cap <= 0) {
      out[name] = t;
      continue;
    }
    const own = t.toModelOutput;
    out[name] = {
      ...t,
      // The SDK's default when a tool has no toModelOutput: text, else JSON.
      toModelOutput: async (o: { toolCallId: string; input: unknown; output: unknown }) =>
        capToolOutput(
          own
            ? await own(o)
            : typeof o.output === "string"
              ? { type: "text", value: o.output }
              : { type: "json", value: JSON.parse(JSON.stringify(o.output ?? null) ?? "null") },
          cap,
        ),
    };
  }
  return out;
}

export function buildTools(deps: AiDeps): ToolSet {
  // The builder reads the graph as the `builder` reader (src/graph/scope.ts)
  // where the host set `graphReaders`: its graph_query, graph_get and
  // graph_walk all go through this view.
  const wiredGraph = (deps.services as { graph?: GraphBackend } | undefined)?.graph;
  const builderGraph = pinnedTo(wiredGraph, "builder") ?? deps.graph;
  const builderServices = builderGraph !== deps.graph ? { ...(deps.services as object), graph: builderGraph } : deps.services;
  /** The static check behind validate_workflow — also the gate on
   *  create_workflow / edit_workflow, so an invalid YAML never becomes a
   *  version. Registry + workflow list come from deps at call time. */
  const validate = async (yaml: string, name?: string) => {
    const workflows = await deps.workspace.listWorkflows().catch(() => []);
    return validateWorkflowYaml(yaml, {
      registry: deps.registry,
      workflows: workflows.map((w) => ({ name: w.name, versions: w.versions })),
      name,
    });
  };
  // The claims layer (plans/claims.md), where the host turned it on: none of
  // the claim tools, and no `claims` arg, are offered without it. This
  // surface is human-supervised, so it is NOT publisher-scoped (like
  // edit_step); what it writes is still stamped `ai`, which keeps the grader
  // deny-list on its checks.
  const claims = deps.claims ?? null;
  const actor: ClaimActor = { publisher: AI_PUBLISHER, scoped: false };
  const claimsArg = claims ? { claims: claimsArgSchema } : {};
  const verifier = claims ? (deps.verifier ?? null) : null;
  /** `edits` on edit_workflow / edit_step (`applyEdits`, authoring.ts): a
   *  small change to a big document without resending it — the document a
   *  read returns is cut at the tool result cap, so "send it back whole"
   *  cannot be the only way to a new version. */
  const editsSchema = z
    .array(
      z.object({
        old: z.string().min(1).describe("Text to replace — must match the current source exactly once (whitespace and indentation included)."),
        new: z.string().describe("Replacement text (empty to delete)."),
      }),
    )
    .min(1)
    .optional()
    .describe(
      "Exact-string replacements applied in order to the ACTIVE version's source — for a small change to a big file, instead of resending it whole. Pass this OR the full source, not both.",
    );
  const bothSources = (what: string) => `Pass either the full ${what} or \`edits\`, not both. Nothing was published.`;
  const noSource = (what: string) => `Pass the full ${what} or \`edits\` (exact-string replacements). Nothing was published.`;
  /** The contract of what a launch can execute, every check `pending` — so
   *  the model reads what its work is claimed to do in the RESULT of the run
   *  it just made, and knows a verdict is coming (plans/claims.md §5). */
  const pendingContract = async (flow: Parameters<typeof subjectsOfFlow>[0], workflowName?: string) => {
    if (!verifier) return {};
    try {
      const ledger = await verifier.pendingLedger(await subjectsOfFlow(flow, deps.workspace, workflowName));
      return ledgerIsEmpty(ledger)
        ? {}
        : { claims: ledger, verify: "pending — the checks run now, detached; a [verify-notification] will start your next turn with each claim's status. Finish this turn normally." };
    } catch {
      return {}; // the run's result never depends on the graph being reachable
    }
  };

  /** `run_when: publish` checks fire at the end of a publish; their verdicts
   *  ride along on the result. */
  const publishChecks = async (kind: "step" | "workflow", name: string) => {
    if (!verifier) return {};
    const r = await verifier.verifyPublish(kind === "step" ? { kind, type: name } : { kind, name }).catch(() => null);
    return r && r.checks.length ? { publishChecks: r.checks.map((k) => ({ claim: k.claimId, check: k.checkId, lastVerify: k.lastVerify })) } : {};
  };
  type ClaimsArg = z.infer<typeof claimsArgSchema>;

  /** Non-blocking: warnings ride along on a successful publish. */
  const withWarnings = <T extends object>(result: T, v: { warnings: Array<{ path: string; message: string }> }) =>
    v.warnings.length ? { ...result, warnings: v.warnings } : result;

  /** A workflow with no owner is adopted by the chat's actor when it publishes
   *  it (plans/mothership-cost-control.md §2). */
  // Every version the builder publishes records who asked for it.
  const publishOpts: PublishOptions = { source: "builder", ...(deps.actor ? { actor: deps.actor } : {}) };
  const adopt = async (name: string) => {
    if (!deps.actor) return;
    const meta = await deps.workspace.getWorkflowMetadata(name).catch(() => null);
    if (meta && !meta.owner) await deps.workspace.setWorkflowOwner(name, deps.actor);
  };
  /** Who a run the builder launches is billed to: the chat's actor, else the
   *  workflow's owner (the principal rule, §2). */
  const principalFor = async (name: string) =>
    deps.actor ?? (await deps.workspace.getWorkflowMetadata(name).catch(() => null))?.owner;

  // Links for a caller OUTSIDE the UI (`deps.publicUrl`: the MCP door) — a
  // `ui` deep link, and artifact links made absolute with their read token.
  // The chat gets neither: its flyout opens the run, and relative links
  // are what the UI resolves.
  const ui = (name: string, runId?: string) =>
    deps.publicUrl
      ? { ui: `${deps.publicUrl}/?wf=${encodeURIComponent(name)}${runId ? `&run=${encodeURIComponent(runId)}` : ""}` }
      : {};
  /** A run's declared deliverables as the run callback resolves them
   *  (`deps.artifactRefs`), plus the `ui` link; nothing when the output
   *  declares none. */
  const links = async (name: string, runId: string, output: unknown, job?: string) => {
    const refs = await deps.artifactRefs?.(runId, output, job).catch(() => undefined);
    const base = deps.publicUrl;
    return { ...(refs ? { artifacts: base ? refs.map((r) => publicRef(r, base)) : refs } : {}), ...ui(name, runId) };
  };
  const detachHint = deps.detach?.hint ?? CHAT_DETACH_HINT;

  return capToolResults({
    list_steps: tool({
      description:
        "List contents of a step path, like a filesystem. Valid paths: 'steps' (shows core/, lib/, custom/), 'steps/core', 'steps/lib', 'steps/lib/<namespace>', 'steps/custom'.",
      inputSchema: z.object({
        path: z
          .string()
          .default("steps")
          .describe(
            "Path to list. Defaults to 'steps' (the root). Use 'steps/lib' to see lib namespaces, 'steps/lib/github' to see steps in a namespace, etc.",
          ),
      }),
      execute: async ({ path }) => lsSteps(path, deps),
    }),

    search_steps: tool({
      description:
        "Search for step types by keyword. Matches against the step type name and its description across core, lib, and custom steps. Returns ranked matches.",
      inputSchema: z.object({
        query: z
          .string()
          .describe("Search keywords, e.g. 'github pr' or 'http request'"),
      }),
      execute: async ({ query }) => searchSteps(query, deps),
    }),

    get_step: tool({
      description:
        "Read a step type's docs before using it: `description` (what it does + a YAML example), `input` (JSON Schema of its config — every field's meaning, default, enum and nesting), and `output` (JSON Schema of what it returns, for {{ id.field }} templates; absent when the step's output is untyped — the description then states the shape). Pass source:true ONLY to author or edit a step (read a custom step before edit_step; mirror a lib step's implementation) — it adds the full TypeScript source of a lib/custom step, which you don't need to use the step in a workflow. Core steps have no source. `recentRuns` (when present) counts this step's KEPT run_step runs — read them with list_runs / get_run using the name `step:<type>`.",
      inputSchema: z.object({
        type: z.string().describe("Step type, e.g. 'http' or 'github/fetch-pr'"),
        source: z
          .boolean()
          .default(false)
          .describe("also return the TypeScript source (lib/custom steps) — for authoring/editing, not for using a step"),
      }),
      execute: async ({ type, source }) => {
        const def = deps.registry[type];
        if (!def) {
          return { error: `Step type "${type}" not found` };
        }
        const recentRuns = (await deps.store.listRuns(stepRunKey(type))).length;
        const verifyCostUsd = deps.verifier ? await deps.verifier.costOf({ kind: "step", type }).catch(() => 0) : 0;
        return {
          type,
          description: def.description,
          ...stepSchemas(def),
          ...(source ? { source: (await readStepSource(type, deps)) ?? null } : {}),
          // Kept single-step runs: list_runs / get_run on the key `step:<type>`.
          ...(recentRuns ? { recentRuns } : {}),
          // What this step's paid checks have cost so far — what its claims cost to keep true.
          ...(verifyCostUsd > 0 ? { verifyCostUsd } : {}),
        };
      },
    }),

    list_secrets: tool({
      description:
        "List the NAMES of credentials available in the deployment's secret store (e.g. GITHUB_TOKEN, GOOGLE_SERVICE_ACCOUNT_JSON). Returns names + metadata ONLY — never the secret values. Use this before authoring a step that needs auth: reference an existing name in ctx.services.secrets.get(\"NAME\"), and if the credential you need isn't listed, tell the user to add it via the Secrets dialog (the value is never visible to you).",
      inputSchema: z.object({}),
      execute: async () => {
        if (!deps.secrets) {
          return { error: "Secret store is not available in this deployment." };
        }
        const secrets = await deps.secrets.list();
        return { secrets: secrets.map((s) => ({ name: s.name, updatedAt: s.updatedAt })) };
      },
    }),

    list_peers: tool({
      description:
        "List the OTHER strut servers this one can act on (plans/federation.md): each { id, label?, description?, repos? (the repositories that server holds), baseUrl }, plus `self` (THIS server's id/label/description/repos, when set — code in those repos is here). \"@<id>\" in the user's message names one. Pass `peer` to list_workflows / get_workflow / run_workflow to act on that strut server instead of this one. Never a token: those stay on the server.",
      inputSchema: z.object({}),
      execute: async () => {
        if (!deps.peers) return { error: "No peers are configured on this strut server (PUT /peers/:id, or STRUT_PEERS)." };
        const peers = await deps.peers.list();
        const self = await deps.peers.self?.();
        return {
          ...(self ? { self } : {}),
          peers,
          ...(peers.length === 0 ? { hint: "No peers on file. A host pushes them (PUT /peers/:id) or a person sets STRUT_PEERS." } : {}),
        };
      },
    }),

    create_step: tool({
      description:
        "Author a NEW custom step type from TypeScript source. The code is a self-contained strut step: `import { z, defineStep } from \"strut\"` and `export default defineStep({ type, input, output, async run(cfg, ctx) {...} })`. Reach external capabilities through `ctx.services` — for network calls use `ctx.services.http(url, opts)` and for credentials `ctx.services.secrets.get(name)` (NOT the global fetch / process.env), so the step is recordable/replayable by run_step's cassette and secrets are scrubbed from fixtures. Call get_step(\"http\", source:true) to read the canonical ctx.services.http example. Prefer raw REST over vendor SDKs; only import a package other than \"strut\" if the deployment has pre-installed it. Use this only for step types that don't exist yet; use edit_step to change an existing one. Publishing as a new step creates version v1.",
      inputSchema: z.object({
        name: z
          .string()
          .describe(
            "Step type name. Slashes nest it (e.g. 'concepts/my-fetcher') and become the registry type.",
          ),
        code: z
          .string()
          .describe(
            "Full TypeScript source. Shape: import { z, defineStep } from \"strut\"; export default defineStep({ type: \"<name>\", input: z.object({...}), output: z.any(), async run(cfg, ctx) { /* use ctx.services for capabilities */ } });",
          ),
        description: z.string().optional(),
        ...claimsArg,
      }),
      execute: async ({ name, code, description, ...rest }) => {
        const contract = (rest as { claims?: ClaimsArg }).claims;
        const invalid = await claims?.validateClaimsArg(contract, actor);
        if (invalid) return { error: `Nothing was published — fix the claims first. ${invalid.error}` };
        const result = await publishNewStep(deps, name, code, description, AI_PUBLISHER);
        deps.registry = await deps.getRegistry();
        const ledger = result.ok && claims ? { claims: await claims.applyClaimsArg({ kind: "step", name }, contract, actor), ...(await publishChecks("step", name)) } : {};
        if (result.ok && result.loaded === false) {
          const { loadError, ...ok } = result;
          return { ...ok, ...ledger, warning: `Published but failed to load into the registry: ${loadError}` };
        }
        return { ...result, ...ledger };
      },
    }),

    edit_step: tool({
      description:
        "Publish a NEW VERSION of an EXISTING custom step (e.g. tweak its prompt, logic, or config schema). Same self-contained rules as create_step. Pass EITHER `code` (the full updated source) OR `edits` (exact-string replacements applied in order to the ACTIVE version's source — for a small change, so you never resend the file; each must match exactly once). Call get_step(type, source:true) first to read the current source. Identical content is a no-op; a change increments the version (v1 → v2 → …) and prior versions are kept for rollback. Built-in core/lib steps cannot be edited.",
      inputSchema: z.object({
        type: z.string().describe("Existing custom step type to edit, e.g. 'concepts/decide'."),
        code: z
          .string()
          .optional()
          .describe("Full updated TypeScript source (same self-contained shape as create_step). Omit when passing `edits`."),
        edits: editsSchema,
        description: z.string().optional(),
        ...claimsArg,
      }),
      execute: async ({ type, code, edits, description, ...rest }) => {
        const contract = (rest as { claims?: ClaimsArg }).claims;
        const invalid = await claims?.validateClaimsArg(contract, actor);
        if (invalid) return { error: `Nothing was published — fix the claims first. ${invalid.error}` };
        let source = code;
        if (edits) {
          if (source !== undefined) return { error: bothSources("step source") };
          const current = await deps.workspace.getStepSource(type);
          if (!current) return { error: `Step "${type}" not found. Use create_step to author a new step.` };
          const r = applyEdits(current.code, edits, "step source");
          if ("error" in r) return r;
          source = r.text;
        } else if (source === undefined) return { error: noSource("step source") };
        const result = await publishStepVersion(deps, type, source, description);
        deps.registry = await deps.getRegistry();
        const ledger = result.ok && claims ? { claims: await claims.applyClaimsArg({ kind: "step", name: type }, contract, actor), ...(await publishChecks("step", type)) } : {};
        if (result.ok && result.loaded === false) {
          const { loadError, ...ok } = result;
          return { ...ok, ...ledger, warning: `Published but failed to load into the registry: ${loadError}` };
        }
        return { ...result, ...ledger };
      },
    }),

    validate_workflow: tool({
      description:
        "Statically check workflow YAML WITHOUT publishing — call this before create_workflow / edit_workflow so a typo doesn't become a published version. Errors (would fail or hang at run time): YAML/unquoted-template problems, an invalid top-level `input:` block, missing/duplicate/unreferenceable step ids, unknown step types, `depends` on unknown ids, dependency cycles, template references to unknown roots ({{ foo.x }} where foo is not a step id / input / params / a loop variable), config fields that fail the step's schema (template-valued fields are skipped — they resolve at run time), subflows naming a workflow/version that doesn't exist. Warnings: unknown config fields, `when` without an `if` gate among its depends, references to steps that aren't upstream dependencies. Returns { ok, errors: [{path, message}], warnings: [...], summary }.",
      inputSchema: z.object({
        yaml: z.string().describe("Full workflow YAML to check"),
        name: z
          .string()
          .optional()
          .describe("The name you will publish under (lets a YAML without `name:` pass, as create_workflow stamps it in)."),
      }),
      execute: async ({ yaml, name }) => validate(yaml, name),
    }),

    create_workflow: tool({
      description:
        "Create and publish a NEW workflow from YAML. If the name already " +
        "exists, a numeric suffix is appended (e.g. `send-email-2`). The " +
        "response includes the final name used. To publish a new version of " +
        "an EXISTING workflow, use `edit_workflow` instead. Pass `category` " +
        "to group the workflow in the UI sidebar (e.g. an experiment or " +
        "project name) — set it when the user asks for one or when the " +
        "workflow clearly belongs to an existing category (see " +
        "list_workflows for categories already in use). The YAML is " +
        "validated first (same checks as validate_workflow): on errors " +
        "nothing is published and the error lists them; warnings are " +
        "returned alongside a successful publish.",
      inputSchema: z.object({
        name: z.string().describe("Workflow name (kebab-case)"),
        yaml: z.string().describe("Full workflow YAML"),
        description: z.string().optional(),
        category: z
          .string()
          .optional()
          .describe(
            "Optional sidebar grouping label (kebab-case, e.g. an experiment name). Omit to leave uncategorized.",
          ),
        ...claimsArg,
      }),
      execute: async ({ name, yaml, description, category, ...rest }) => {
        const v = await validate(yaml, name);
        if (!v.ok) return { error: formatValidationErrors(v), validation: v };
        // The YAML's own `claims:` block and the arg are one contract (merged by text).
        const contract = claims ? mergeClaimSpecs(claimsBlockOf(yaml), (rest as { claims?: ClaimsArg }).claims) : undefined;
        const invalid = await claims?.validateClaimsArg(contract, actor);
        if (invalid) return { error: `Nothing was published — fix the claims first. ${invalid.error}` };
        const { name: finalName, version } = await deps.workspace.createWorkflow(
          name,
          yaml,
          description,
          category,
          undefined,
          publishOpts,
        );
        await adopt(finalName);
        // Rebuild registry in case the workflow references new patterns
        deps.registry = await deps.getRegistry();
        return withWarnings(
          {
            ok: true,
            name: finalName,
            version,
            renamed: finalName !== name,
            requested: name,
            ...ui(finalName),
            ...(claims ? { claims: await claims.applyClaimsArg({ kind: "workflow", name: finalName }, contract, actor), ...(await publishChecks("workflow", finalName)) } : {}),
          },
          v,
        );
      },
    }),

    edit_workflow: tool({
      description:
        "Publish a NEW VERSION of an EXISTING workflow. Pass EITHER `yaml` " +
        "(the full updated YAML) OR `edits` (exact-string replacements " +
        "applied in order to the ACTIVE version's YAML — for a small change, " +
        "e.g. one params default, so you never resend the file; each must " +
        "match exactly once). Call get_workflow first to read the current " +
        "source. Identical content is " +
        "a no-op; a change increments the version (v1 → v2 → …) and activates " +
        "it, retaining prior versions for rollback. Use this for STRUCTURAL " +
        "changes (adding/removing steps, rewiring `depends`, or promoting a " +
        "winning `params` default). To merely try a different prompt or " +
        "threshold value, do NOT publish a version — pass `params` to " +
        "run_workflow instead (those are runs, not versions). The YAML is " +
        "validated first (same checks as validate_workflow): on errors no " +
        "version is published and the error lists them; warnings ride along " +
        "on success.",
      inputSchema: z.object({
        name: z.string().describe("Existing workflow name to edit"),
        yaml: z.string().optional().describe("Full updated workflow YAML. Omit when passing `edits`."),
        edits: editsSchema,
        description: z.string().optional(),
        category: z
          .string()
          .optional()
          .describe(
            "Optional sidebar grouping label. Only pass to CHANGE the category (to merely re-categorize without editing YAML, use set_workflow_category).",
          ),
        ...claimsArg,
      }),
      execute: async ({ name, yaml: whole, edits, description, category, ...rest }) => {
        const meta = await deps.workspace.getWorkflowMetadata(name);
        if (!meta) {
          return {
            error: `Workflow "${name}" not found. Use create_workflow to author a new one.`,
          };
        }
        let yaml = whole;
        if (edits) {
          if (yaml !== undefined) return { error: bothSources("workflow YAML") };
          const r = applyEdits(await deps.workspace.getWorkflowSource(name, meta.active), edits, "workflow YAML");
          if ("error" in r) return r;
          yaml = r.text;
        } else if (yaml === undefined) return { error: noSource("workflow YAML") };
        const v = await validate(yaml, name);
        if (!v.ok) return { error: formatValidationErrors(v), validation: v };
        // The YAML's own `claims:` block and the arg are one contract (merged by text).
        const contract = claims ? mergeClaimSpecs(claimsBlockOf(yaml), (rest as { claims?: ClaimsArg }).claims) : undefined;
        const invalid = await claims?.validateClaimsArg(contract, actor);
        if (invalid) return { error: `Nothing was published — fix the claims first. ${invalid.error}` };
        let result;
        try {
          result = await deps.workspace.publishWorkflowByContent(
            name,
            yaml,
            description,
            category,
            undefined,
            publishOpts,
          );
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
        await adopt(name);
        deps.registry = await deps.getRegistry();
        return withWarnings(
          {
            ok: true,
            name,
            version: result.version,
            changed: result.changed,
            ...(result.changed && seededNote(meta, name) ? { note: seededNote(meta, name) } : {}),
            ...ui(name),
            ...(claims ? { claims: await claims.applyClaimsArg({ kind: "workflow", name }, contract, actor), ...(await publishChecks("workflow", name)) } : {}),
          },
          v,
        );
      },
    }),

    // ── Claims (plans/claims.md §2, door two) — graph-backed workspaces only.
    ...(claims
      ? {
          add_claim: tool({
            description:
              "State how a step or workflow SHOULD behave, with the check(s) that test it. One claim may be about SEVERAL subjects (a contract two steps share) — attach it rather than writing it twice. Use this for a subject you are not republishing; when you ARE publishing, pass `claims` to create_step / edit_step / create_workflow / edit_workflow instead. Every claim needs at least one check; evidence is produced by verifying runs, never by this call. Returns { id, checks: [ids] }.",
            inputSchema: z.object({
              subjects: z.array(subjectSchema).min(1),
              text: z.string().describe("ONE plain sentence: behavior, not mechanism; never the output schema restated."),
              checks: z.array(checkSpecSchema).min(1),
            }),
            execute: async ({ subjects, text, checks }) => claims.addClaim({ subjects, text, checks }, actor),
          }),

          list_claims: tool({
            description:
              "A subject's active claims, each with its checks (id, step type + config or external description, when/policy) and its status COMPUTED from evidence: supported | refuted | stale (evidence is about an older version) | unknown (never checked). `assertedOnly` = the verdict rests on a model's or person's word, nothing observed; `unverified` = active checks with no evidence about the active version; `openSlot` = an external check is waiting on someone.",
            inputSchema: z.object({ subject: subjectSchema }),
            execute: async ({ subject }) => {
              const listing = await claims.listClaims(subject);
              if (!("ok" in listing) || !verifier) return listing;
              const verifyCostUsd = await verifier.costOf(subject.kind === "step" ? { kind: "step", type: subject.name } : { kind: "workflow", name: subject.name }).catch(() => 0);
              return verifyCostUsd > 0 ? { ...listing, verifyCostUsd } : listing;
            },
          }),

          edit_claim: tool({
            description:
              "Reword a claim. Claims are immutable once written, so this creates a SUCCESSOR that supersedes it and returns the successor's id: attachments and checks carry over, the old evidence stays on the old node, and the successor starts `unknown` until a run is verified again. Never publishes a workflow/step version.",
            inputSchema: z.object({ id: z.string().describe("Claim id (from list_claims)"), text: z.string() }),
            execute: async ({ id, text }) => claims.editClaim(id, text, actor),
          }),

          retire_claim: tool({
            description: "Retire a claim that no longer holds as a requirement. It is never deleted — its evidence and history stay — it just stops being part of the contract.",
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => claims.retireClaim(id, actor),
          }),

          attach_claim: tool({
            description: "Attach an EXISTING claim to another subject — how a contract is shared (its checks come along), never by copying it. Each subject gets its own status. Attaching twice is a no-op.",
            inputSchema: z.object({ id: z.string(), subject: subjectSchema }),
            execute: async ({ id, subject }) => claims.attachClaim(id, subject, actor),
          }),

          detach_claim: tool({
            description: "Detach a claim from ONE subject (it stays on its others). A claim's last subject cannot be detached — retire the claim instead.",
            inputSchema: z.object({ id: z.string(), subject: subjectSchema }),
            execute: async ({ id, subject }) => claims.detachClaim(id, subject, actor),
          }),

          add_check: tool({
            description:
              "Add another instrument to an existing claim — e.g. a free `exec` on every run beside an `llm` judge on change. Each check keeps its own policy, cost and evidence stream; a refutation from ANY check on the active version makes the claim refuted.",
            inputSchema: z.object({ claim: z.string().describe("Claim id"), check: checkSpecSchema }),
            execute: async ({ claim, check }) => claims.addCheck(claim, check, actor),
          }),

          edit_check: tool({
            description:
              "Change a check (its step, config, when, policy…). Pass only the fields to change. Checks are immutable once written: this creates a SUCCESSOR and returns its id; the old check's evidence stops counting — a changed instrument has measured nothing yet — so the claim reads `unknown` until it runs again.",
            inputSchema: z.object({ id: z.string().describe("Check id (from list_claims)"), patch: checkSpecSchema }),
            execute: async ({ id, patch }) => claims.editCheck(id, patch, actor),
          }),

          retire_check: tool({
            description: "Retire a check. Refused when it is the claim's LAST active check — add the replacement first (add_check), or retire the claim.",
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => claims.retireCheck(id, actor),
          }),

          ...(verifier
            ? {
                verify_run: tool({
                  description:
                    "Verify a finished run NOW and wait for it: run the checks of every claim on the subjects the run executed, and write the evidence. Runs are verified automatically after they finish, so use this to RE-verify — after adding or editing a claim or check (only checks with no evidence for this run yet execute; it never duplicates), to backfill an older run, or to fire `manual` checks. `name` is the workflow, or `step:<type>` for a kept run_step run. Returns `claims` — the ledger: every claim on those subjects with its computed status and each check's lastVerify: { ran } | { skipped: policy | budget | cannot-launch | unknown-version | denied, reason? } | { planned: <evidence id> }.",
                  inputSchema: z.object({
                    name: z.string().describe("Workflow name, or `step:<type>` for a kept single-step run"),
                    runId: z.string(),
                  }),
                  execute: async ({ name, runId }) => {
                    const result = await verifier.verifyRun(name, runId, { explicit: true });
                    if (result.skipped) return result;
                    return { ...result, claims: await verifier.ledger(result) };
                  },
                }),

                add_evidence: tool({
                  description:
                    "Record something YOU observed about a claim on a specific run — only what you actually saw with a tool (ffprobe output, a transcript you read, a graph_query result); `content` must say what and how. It is stored as ASSERTED (a model's word, flagged `assertedOnly` until a check observes the same thing), sourced to that run and the version it executed. If an external check is waiting on this run (an open slot), this answers it. Never use it to mark work as passing without looking.",
                  inputSchema: z.object({
                    claim: z.string().describe("Claim id (from list_claims)"),
                    name: z.string().describe("The run's workflow name, or `step:<type>` for a kept single-step run"),
                    runId: z.string(),
                    supports: z.boolean().describe("true: what you saw supports the claim; false: it refutes it"),
                    content: z.string().describe("What you observed, and with which tool — one bounded statement"),
                    subject: subjectSchema.optional().describe("Only when the run executed several of the claim's subjects"),
                    slot: z.string().optional().describe("Evidence id of the open slot to fill (from lastVerify.planned); found automatically for this run when omitted"),
                  }),
                  execute: async ({ claim, name, runId, supports, content, subject, slot }) =>
                    verifier.addEvidence({
                      claim,
                      name,
                      runId,
                      supports,
                      content,
                      ...(subject ? { subject: toSubjectRef(subject) } : {}),
                      ...(slot ? { slot } : {}),
                      by: AI_PUBLISHER,
                      mode: "asserted",
                    }),
                }),
              }
            : {}),
        }
      : {}),

    set_workflow_category: tool({
      description:
        "Set or clear an existing workflow's sidebar category (the grouping " +
        "label in the UI). Metadata-only: no new version is published and the " +
        "workflow YAML is untouched. Use when the user asks to categorize, " +
        "re-categorize, or group workflows. Check list_workflows first to " +
        "reuse an existing category name where one fits.",
      inputSchema: z.object({
        name: z.string().describe("Existing workflow name"),
        category: z
          .string()
          .nullable()
          .describe("New category label, or null to clear it"),
      }),
      execute: async ({ name, category }) => {
        try {
          await deps.workspace.setWorkflowCategory(name, category);
          return { ok: true, name, category };
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      },
    }),

    // Schedules (plans/automations.md). Thin wrappers: every rule lives in
    // the policy layer the HTTP routes share. The RESULT carries the computed
    // `summary` + `next` fires, so the model confirms from facts.
    ...(deps.automations
      ? {
          list_automations: tool({
            description:
              "List automations (schedules that launch a workflow): each with its trigger, a plain-sentence `summary`, " +
              "`nextRunAt`, its `lastRun`, whether it is `running`, and `lastFireError` when a fire launched nothing. " +
              "Omit `workflow` to list them all.",
            inputSchema: z.object({ workflow: z.string().optional().describe("Only this workflow's automations") }),
            execute: async ({ workflow }) => {
              try {
                return { automations: await deps.automations!.list(workflow) };
              } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
              }
            },
          }),

          set_automation: tool({
            description:
              "Create an automation on a workflow, or (with `id`) edit one — only the fields you pass change. Metadata-only: " +
              "NO workflow version is published. Pause/resume with { id, enabled }. Returns the stored automation plus " +
              "`summary` (the schedule as a sentence) and `next` (the next five fires, ISO) — confirm to the user from those.",
            inputSchema: z.object({
              workflow: z.string().describe("Existing workflow name"),
              id: z.string().optional().describe("An existing automation's id, to edit it. Omit to create."),
              name: automationDraftSchema.shape.name.optional().describe("Short human label, e.g. 'Morning mentions digest'. Required to create."),
              trigger: triggerSchema.optional().describe("WHEN it runs. Required to create. " + (triggerSchema.description ?? "")),
              input: automationInputSchema.optional(),
              enabled: z.boolean().optional().describe("false = paused. Default true."),
            }),
            execute: async ({ workflow, id, ...fields }) => {
              try {
                // Scheduling is an edit: an ownerless workflow is adopted by the chat's actor.
                await adopt(workflow);
                return id ? await deps.automations!.update(workflow, id, fields) : await deps.automations!.create(workflow, fields);
              } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
              }
            },
          }),

          delete_automation: tool({
            description: "Delete an automation. To stop it temporarily, prefer set_automation { id, enabled: false }.",
            inputSchema: z.object({ workflow: z.string(), id: z.string() }),
            execute: async ({ workflow, id }) => {
              try {
                return await deps.automations!.remove(workflow, id);
              } catch (err) {
                return { error: err instanceof Error ? err.message : String(err) };
              }
            },
          }),
        }
      : {}),

    set_active_version: tool({
      description:
        "ROLLBACK: make a prior version of a workflow or custom step the ACTIVE one — the version runs use (and, for steps, the one loaded in the registry). No new version is published and history is kept; later versions remain available to re-activate. Use this when a newer version turns out worse (\"go back to v2\") instead of republishing old source as yet another version. Call get_workflow first to see a workflow's versions; for a step, an unknown version here reports the available ones.",
      inputSchema: z.object({
        kind: z.enum(["workflow", "step"]).describe("What to roll back: a published workflow or a custom step."),
        name: z.string().describe("Workflow name, or custom step type (e.g. 'concepts/decide')."),
        version: z.string().describe("Version label to activate, e.g. 'v2'."),
      }),
      execute: async ({ kind, name, version }) => {
        try {
          if (kind === "workflow") {
            await deps.workspace.setActiveVersion(name, version);
          } else {
            if (deps.publishingEnabled === false) {
              return { error: "Step versioning is disabled in this deployment (the registry is provided in code)." };
            }
            await deps.workspace.setActiveStepVersion(name, version);
          }
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
        // A step switch changes what's loaded; a workflow switch may change
        // which custom steps are referenced. Either way, refresh.
        deps.registry = await deps.getRegistry();
        return { ok: true, kind, name, active: version };
      },
    }),

    list_workflows: tool({
      description:
        "List published workflows — each one's name, description, category and active version (and publisher stamp when set) — up to `limit` (default 100). The result carries `total`, and a `hint` when the list was cut: call again with `query` then (keywords; every word must hit the name, category or description; name hits rank first). Use this to discover what exists before creating a new workflow or referencing one in a subflow. get_workflow for a workflow's YAML and versions; list_automations for its schedules.",
      inputSchema: z.object({
        query: z
          .string()
          .optional()
          .describe("Keywords to filter by, e.g. 'youtube clip' — every word must hit the name, category or description. Omit to list everything (up to limit)."),
        limit: z
          .number()
          .int()
          .positive()
          .default(DEFAULT_WORKFLOW_LIST_LIMIT)
          .describe("Max workflows to return (default 100)."),
        peer: z.string().optional().describe("List the workflows of THAT peer instead (an id from list_peers)."),
      }),
      execute: async ({ query, limit, peer }) => {
        if (peer) {
          if (!deps.peers) return { error: "No peers are configured on this strut." };
          return listPeerWorkflows(deps.peers, peer, query, limit);
        }
        return listWorkflowEntries(deps.workspace, query, limit);
      },
    }),

    get_workflow: tool({
      description:
        "Get a published workflow's full YAML source plus its version metadata. Defaults to the active version; pass `version` for a specific one. Use this to read an existing workflow before editing, referencing it in a subflow, or running it.",
      inputSchema: z.object({
        name: z.string().describe("Workflow name"),
        version: z
          .string()
          .optional()
          .describe("Optional specific version. Defaults to the active version."),
        peer: z.string().optional().describe("Read the workflow from THAT peer instead (an id from list_peers)."),
      }),
      execute: async ({ name, version, peer }) => {
        if (peer) {
          if (!deps.peers) return { error: "No peers are configured on this strut." };
          return readPeerWorkflow(deps.peers, peer, name, version);
        }
        return readWorkflow(deps.workspace, name, version);
      },
    }),

    run_workflow: tool({
      description:
        "Run a published workflow with a given input and return the result. Use this to test workflows you just created. Returns status (success/error), output (on success), error details (on failure), and the runId. " +
        `Long runs AUTO-DETACH: if the run is still executing after the wait window, this returns { status: 'running', detached: true, runId } and the run continues in the background — ${detachHint} ` +
        "With `peer` the workflow runs on THAT strut server (list_peers) and this call waits for its result — never detached; the run, its files and artifacts stay on the peer. A peer runs only a workflow whose YAML says `peer: true`, as published: leave `params` out.",
      inputSchema: z.object({
        name: z.string().describe("Workflow name to run"),
        input: z
          .any()
          .optional()
          .describe(
            "Input passed to the workflow as a JSON OBJECT (not a string), referenced in step configs via {{ input.* }} — the run subject, e.g. { owner, repo, pull_number }. Use {} if none.",
          ),
        params: z
          .record(z.string(), z.any())
          .optional()
          .describe(
            "Optional overrides for the workflow's `params` knobs (prompts, thresholds, sample sizes). Shallow-merged over the workflow's `params` defaults — set just the knobs you want to vary for this trial. Referenced in step configs via {{ params.* }}.",
          ),
        version: z
          .string()
          .optional()
          .describe("Optional specific version. Defaults to the active version."),
        peer: z.string().optional().describe("Run the workflow on THAT peer instead (an id from list_peers); awaited to completion."),
      }),
      // A generator: every yield but the last is a PRELIMINARY result (a
      // `tool-progress` chat event) — the first says the run exists, so the
      // UI opens it while it executes. Only the last yield reaches the model.
      execute: async function* ({ name, input, params, version, peer }, callOpts) {
        if (peer) {
          if (!deps.peers) {
            yield { ok: false, error: "No peers are configured on this strut." };
            return;
          }
          // The run is the peer's: launched there as this chat's actor,
          // followed over its event stream (plans/federation.md §2.2).
          try {
            yield await runOnPeer(
              deps.peers,
              {
                peer,
                workflow: name,
                ...(version ? { version } : {}),
                input: coerceJsonArg(input) ?? {},
                ...(params ? { params: coerceJsonArg(params) as Record<string, unknown> } : {}),
                ...(deps.actor ? { actor: deps.actor } : {}),
              },
              callOpts?.abortSignal ? { signal: callOpts.abortSignal } : {},
            );
          } catch (err) {
            yield { ok: false, peer, workflow: name, error: err instanceof Error ? err.message : String(err) };
          }
          return;
        }
        let flow;
        try {
          flow = version
            ? await deps.workspace.getWorkflowVersion(name, version)
            : await deps.workspace.getWorkflow(name);
        } catch (err) {
          yield {
            ok: false,
            error: `Workflow not found: ${err instanceof Error ? err.message : String(err)}`,
          };
          return;
        }
        const disabled = await workflowDisabled(deps.workspace, name);
        if (disabled) {
          yield { ok: false, error: disabled };
          return;
        }

        // Generate the runId here (not in the runner) so the detached stub
        // can report it before the run finishes.
        const runId = generateRunId();
        const startedAt = Date.now();
        // Register with the host's controller registry (when wired) so the
        // run is cancellable/pausable and lists as live from launch.
        // Registration refuses a new run while the deployment drains
        // (src/drain.ts): the model reads why.
        let tracked: ReturnType<NonNullable<AiDeps["trackRun"]>> | undefined;
        try {
          tracked = deps.trackRun?.(name, runId);
        } catch (err) {
          yield { ok: false, error: err instanceof Error ? err.message : String(err) };
          return;
        }
        // This chat wants the verdict: the verify pass that follows the run
        // wakes it with a [verify-notification].
        if (verifier) deps.watchVerify?.(runId);
        const contract = await pendingContract(flow, name);
        const principal = await principalFor(name);
        const promise = runWorkflow(flow, coerceJsonArg(input) ?? {}, deps.registry, {
          runId,
          store: deps.store,
          workspace: deps.workspace,
          services: deps.services,
          params: coerceJsonArg(params) as Record<string, unknown> | undefined,
          controller: tracked?.controller,
          workflowHash:
            (await deps.workspace.getWorkflowHash(name, version)) ?? undefined,
          stepHashes: await stepHashesFor(deps.workspace, flow),
          ...(deps.actor ? { actor: deps.actor } : {}),
          ...(principal ? { principal } : {}),
        }).finally(() => tracked?.untrack());
        yield { status: "running", workflow: name, runId };

        // No detach seam (tests / non-chat embedders) → await as before.
        const detach = deps.detach;
        if (!detach) {
          const result = await promise;
          yield { ...result, ...contract, ...(await links(name, runId, result.output)) };
          return;
        }

        // Dispatch mode: race the run against the wait window. Fast runs
        // return synchronously (the quick inner-loop path); a run that
        // outlives the window converts to detached — the host takes the
        // pending promise and wakes the chat when it settles.
        const pending = Symbol("pending");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const winner = await Promise.race([
          promise,
          new Promise<typeof pending>((res) => {
            timer = setTimeout(() => res(pending), detach.waitMs);
          }),
        ]).finally(() => clearTimeout(timer));
        if (winner !== pending) {
          yield { ...winner, ...contract, ...(await links(name, runId, winner.output)) };
          return;
        }

        detach.onDetach({ workflow: name, runId, startedAt, promise });
        yield {
          status: "running",
          detached: true,
          runId,
          ...contract,
          workflow: name,
          ...ui(name, runId),
          note: `Run still executing after ${Math.round(detach.waitMs / 1000)}s — it continues detached in the background: ${detachHint}`,
        };
      },
    }),

    run_step: tool({
      description:
        "Run a SINGLE step in isolation with a given config + input, and return its output + events — WITHOUT wiring it into a workflow. This is the inner loop for authoring an adapter: create_step → run_step → edit_step → run_step until the output is right. " +
        "Set cassette:'record' to run live AND capture the step's external service calls (http, etc.) to a reusable fixture (secrets are scrubbed); then cassette:'replay' to iterate OFFLINE against that fixture — deterministic, no rate limits, no cost, no side effects (so you don't, e.g., create a real charge on every test). " +
        "Returns { runId, status, output?, error?, events, recorded?, kept? } — `kept` is the run-store key (`step:<type>`) when the run was persisted.",
      inputSchema: z.object({
        type: z.string().describe("Step type to run, e.g. 'stripe/list-charges' or 'http'."),
        config: z
          .record(z.string(), z.any())
          .optional()
          .describe("The step's config (same shape as in a workflow). Templates like {{ input.* }} / {{ params.* }} are resolved."),
        input: z
          .any()
          .optional()
          .describe("Workflow input object, referenced in config via {{ input.* }}."),
        params: z
          .record(z.string(), z.any())
          .optional()
          .describe("Params knobs, referenced via {{ params.* }}."),
        cassette: z
          .enum(["record", "replay"])
          .optional()
          .describe("record: run live + capture external calls to a fixture. replay: serve them from the fixture (offline). Omit for a plain live run."),
        cassetteName: z
          .string()
          .optional()
          .describe("Fixture name (defaults to the step type). Use distinct names to keep multiple scenarios per step."),
        keep: z.boolean().optional().describe('Persist this run under the run-store key `step:<type>` (read it back with list_runs / get_run on that key). Runs of a step that has claims are kept automatically — they can become evidence; set this to keep a run of a step that has none.'),
      }),
      execute: async ({ type, config, input, params, cassette, cassetteName, keep }) => {
        const registry = deps.registry;
        if (!registry[type]) return { error: `Step type "${type}" not found` };
        if (cassette && !deps.dataDir) {
          return { error: "Cassette record/replay is unavailable (no local data dir configured)." };
        }
        const result = await runStep(
          type,
          registry,
          deps.services,
          {
            config: coerceJsonArg(config) as Record<string, unknown> | undefined,
            input: coerceJsonArg(input),
            params: coerceJsonArg(params) as Record<string, unknown> | undefined,
            workspace: deps.workspace,
            keep: keep === true,
            ...(deps.actor ? { actor: deps.actor, principal: deps.actor } : {}),
            ...(cassette
              ? { cassette: { mode: cassette, path: cassettePath(deps.dataDir!, cassetteName ?? type) } }
              : {}),
          },
          {
            store: deps.store,
            workspace: deps.workspace,
            claims: claims?.reader ?? null,
            onKept: (key, runId) => {
              if (verifier) deps.watchVerify?.(runId);
              verifier?.schedule(key, runId);
            },
          },
        );
        // The step's `step.end` and the run's `run.end` repeat `output` — the
        // model reads it once (a big output came back three times, 560k tokens).
        const events = result.events.map((e) =>
          (e.type === "step.end" || e.type === "run.end") && "output" in e ? (({ output: _, ...rest }) => rest)(e) : e,
        );
        const slim = { ...result, events };
        // A kept run is being verified: show the step's contract, pending.
        return result.kept ? { ...slim, ...(await pendingContract({ name: type, steps: [{ id: runStepId(type), type, config: {} }] })) } : slim;
      },
    }),

    list_runs: tool({
      description:
        "List past runs of a workflow (newest first), each with its status, duration, and timestamps. Use this to inspect a workflow's run history — e.g. to compare experiment runs or find a failing run. Then call get_run for a specific run's full input/output/events.",
      inputSchema: z.object({
        name: z.string().describe("Workflow name whose runs to list"),
        limit: z
          .number()
          .int()
          .positive()
          .default(20)
          .describe("Max number of recent runs to return (default 20)."),
      }),
      execute: async ({ name, limit }) => {
        return { workflow: name, runs: await listRunSummaries(deps.store, name, limit) };
      },
    }),

    get_run: tool({
      description:
        "One run, as a tree: its summary (input/output previews, status, error, duration), `errors` — the deepest ones first, the run's failure chain at the top, each with the siblings that ran before it — and `steps`, the top-level steps with everything below each ROLLED UP (`children`: count, status histogram, by step type — an agent's tool calls by tool — and the last few ids). The size follows the workflow's shape, never how long it ran. Zoom with `path` (any event path: `wf/agent`, `wf/items#3`, `wf/agent/042-bash`): that node becomes `focus`, with its logged input/output and error stack, and `steps` lists its children one level deep. A long list keeps its head, its tail and every error, with `{ omitted, from, to }` gaps between. `fullEvents: true` adds payloads to every node in view (previews, cut to the budget). Everything is cut to ~20k chars; a `hint` says so when it was. Agent transcripts are never included.",
      inputSchema: z.object({
        name: z.string().describe("Workflow name"),
        runId: z.string().describe("Run id (a millisecond timestamp, from list_runs)"),
        path: z
          .string()
          .optional()
          .describe(
            "Zoom to one node by its event path (from `errors`, `steps`, or search_runs): it becomes `focus` with payloads, and `steps` lists its children. Omit for the run's top level.",
          ),
        fullEvents: z
          .boolean()
          .default(false)
          .describe("Also put input/output previews on every listed node (default false: only the focus node carries payloads)."),
        wait: z
          .number()
          .int()
          .min(0)
          .max(MAX_RUN_WAIT_MS)
          .optional()
          .describe(
            `Milliseconds to wait for the run to FINISH before reading it (max ${MAX_RUN_WAIT_MS}). For a run that detached: call this with wait until \`status\` is terminal (success | error | cancelled); a run still going when the wait is up is read as it stands.`,
          ),
      }),
      execute: async ({ name, runId, path, fullEvents, wait }) => {
        // The summary is written when the run finalizes — its absence is "still going".
        if (wait) {
          const deadline = Date.now() + wait;
          while (!(await deps.store.getRunSummary(name, runId)) && Date.now() < deadline) await sleep(Math.min(500, deadline - Date.now()));
        }
        const view = await readRun(deps.store, name, runId, { path, fullEvents });
        if ("error" in view) return view;
        const summary = await deps.store.getRunSummary(name, runId);
        const l = await links(name, runId, summary?.output, summary?.job);
        return { ...view, ...(l.artifacts ? { summary: { ...view.summary, artifacts: l.artifacts } } : {}), ...(l.ui ? { ui: l.ui } : {}) };
      },
    }),

    search_runs: tool({
      description:
        "Grep across a workflow's recent runs: match a regex against every event's JSON (inputs, outputs, errors) and get back (runId, event path, snippet) tuples plus a per-run frequency summary. The cross-run complement to get_run — use it to answer 'which runs hit this, and how often?' (e.g. a recurring error signature across a batch), then get_run to investigate one run. Note: tool outputs are truncated in the event log (~1500 chars), so a signature deep in long output can be missed.",
      inputSchema: z.object({
        name: z.string().describe("Workflow name whose runs to search"),
        pattern: z
          .string()
          .describe(
            "JavaScript regular expression matched against each event's JSON line, e.g. \"command not found|ModuleNotFoundError\".",
          ),
        runIds: z
          .array(z.string())
          .optional()
          .describe("Explicit run ids to search. Default: the newest runLimit runs."),
        runLimit: z
          .number()
          .int()
          .positive()
          .default(20)
          .describe("How many recent runs to scan when runIds is absent (default 20)."),
        maxMatches: z
          .number()
          .int()
          .positive()
          .default(50)
          .describe(
            "Cap on returned matches; scanning stops once reached (truncated: true). Narrow the pattern or run window rather than raising this (default 50).",
          ),
        ignoreCase: z.boolean().default(true).describe("Case-insensitive matching (default true)."),
      }),
      execute: async ({ name, pattern, runIds, runLimit, maxMatches, ignoreCase }) => {
        return searchRunEvents(deps.store, name, pattern, { runIds, runLimit, maxMatches, ignoreCase });
      },
    }),

    // Run control — only when the host wires `deps.controlRun` (the standard
    // server does): the builder can stop/park a live run it launched, not
    // just launch it. Same code path as the HTTP control endpoints.
    ...(deps.controlRun ? runControlTools(deps.controlRun, deps.resumeRun) : {}),

    // Elicitation — only when the host wires `deps.openElicitation` (the
    // chat does; embedders/tests without it get neither tool).
    ...(deps.openElicitation ? elicitationTools(deps) : {}),

    // The app/* steps as the builder's tools (plans/apps.md §8): a step's
    // input schema is the tool schema and its run() the executor, under a
    // context with no run — app paths then resolve against the server's
    // data directory (app/_shared.ts), where the editor and bash work, or
    // in container mode the builder's own folder, where they do then. The
    // same steps are a job agent's through agentTools and anyone's through
    // run_step: one implementation, three doors.
    ...buildRegistryTools(
      deps.registry ? expandAgentTools([...BUILDER_REGISTRY_TOOLS], deps.registry).filter((t) => !PROPOSAL_ONLY_APP_STEPS.has(t)) : [],
      deps.registry,
      {
        runId: "",
        path: "builder",
        scope: {},
        input: undefined,
        emit: async () => {},
        services: deps.services,
        registry: deps.registry,
        ...(deps.actor ? { actor: deps.actor, principal: deps.actor } : {}),
        ...(deps.shell?.sandbox ? { sandbox: { folders: [deps.shell.cwd], sockets: deps.shell.cwd } } : {}),
      },
      tool,
    ),

    // The text editor the agent step has (`str_replace_based_edit_tool`,
    // its `textEdit` handler), sandboxed to the builder's data directory, or
    // its own folder in container mode — the same root as bash: a front-end project (an app) wants an editor,
    // and a workflow or a step still travels as a tool argument. Offered
    // where bash is: with `deps.shell`.
    ...(deps.shell
      ? {
          str_replace_based_edit_tool: tool({
            description:
              `View and edit text files under ${deps.shell.sandbox ? "your folder" : "the server's data directory"} (where bash runs; scratch/ is yours — an app you build lives at scratch/apps/<name>). Commands: ` +
              "`view` (path; a directory lists its entries; optional view_range [start, end]), `create` (path, file_text), " +
              "`str_replace` (path, old_str — must match EXACTLY once — new_str), `insert` (path, insert_line — 0 = top of file — insert_text). " +
              "Paths are relative to that directory or absolute inside it; nothing outside it.",
            inputSchema: z.object({
              command: z.enum(["view", "create", "str_replace", "insert"]),
              path: z.string().describe("The file (or, for view, a directory), relative to where bash runs."),
              file_text: z.string().optional().describe("create: the whole file."),
              old_str: z.string().optional().describe("str_replace: the text to replace — exactly one match."),
              new_str: z.string().optional().describe("str_replace: its replacement."),
              insert_line: z.number().int().nonnegative().optional().describe("insert: after this line (0 = top of file)."),
              insert_text: z.string().optional().describe("insert: the text to insert."),
              view_range: z.array(z.number().int()).length(2).optional().describe("view: [start, end] lines (1-based; end -1 = the last)."),
            }),
            // Container mode: `bash` runs in a sandbox on the same folder, as
            // its user, so what this makes there is that user's.
            execute: async (input) => {
              const { cwd, sandbox } = deps.shell!;
              if (sandbox) await mkdir(cwd, { recursive: true });
              return textEditIn(input as TextEditInput, cwd, undefined, sandbox ? [cwd] : undefined);
            },
          }),
        }
      : {}),

    // Build-time shell — only offered when the host wires `deps.shell` (the
    // standard server does; embedders/tests without it get no bash tool).
    ...(deps.shell
      ? {
          bash: tool({
            description:
              (deps.shell.sandbox
                ? "Execute a bash command in a sandbox: a container that sees one folder of its own, kept between calls (the file tool's), and nothing else of the server — for BUILD-TIME exploration while authoring: curl an API to see its real response shape before writing a step, clone a repo to inspect a data format, check a CLI exists."
                : "Execute a bash command in the server's data directory — for BUILD-TIME exploration while authoring: curl an API to see its real response shape before writing a step, clone a repo into scratch/ to inspect a data format, check a CLI exists, read a run's file outputs under artifacts/<runId>/.") +
              " Commands run under a scrubbed environment (no server API keys — use placeholder values when probing an authed API, or author the step and run_step it with the real secret). This tool is NOT how production workflows reach the outside world: steps you author must still use ctx.services.http + ctx.services.secrets so runs stay recordable and secrets scrubbed. Output is captured with a cap; default timeout 30s (raise timeoutMs up to 10 min for clones/installs).",
            inputSchema: z.object({
              command: z.string().describe("The bash command to execute"),
              timeoutMs: z
                .number()
                .int()
                .positive()
                .max(600_000)
                .default(30_000)
                .describe("Kill the command after this long (default 30s, max 10 min)."),
            }),
            execute: async ({ command, timeoutMs }) => {
              const { cwd, sandbox } = deps.shell!;
              try {
                // Lazy so embedders that never call bash don't load the module.
                const { runShell } = await import("../shell.js");
                // Container mode: in a sandbox for this call, in its own folder.
                // Its scratch/ is made here first, so it is the sandbox's user's
                // from the start (and never through a link, src/links.ts).
                if (sandbox) {
                  await mkdir(cwd, { recursive: true });
                  await mkdir(pathInside(cwd, "scratch/apps"), { recursive: true });
                  return { output: await sandbox((box) => runShell(command, box.folders[0]!, timeoutMs, 20_000, undefined, box.start)) };
                }
                // scratch/ always exists — the advertised home for clones and
                // experiments, so they never land among workspace internals.
                await mkdir(join(cwd, "scratch"), { recursive: true });
                return { output: await runShell(command, cwd, timeoutMs, 20_000) };
              } catch (e) {
                return { error: e instanceof Error ? e.message : String(e) };
              }
            },
          }),
        }
      : {}),

    // Read-only raw Cypher — only when the host wires a graph backend
    // (`deps.graph`). The builder's verification loop for graph-writing
    // workflows; see graph/query.ts for why it is read-only and capped. The
    // `graph/query` step is the same read for a workflow.
    ...(deps.graph
      ? {
          graph_query: tool({
            description:
              `Run a READ-ONLY Cypher query against this server's graph (${deps.graph.kind === "ladybug" ? "a LadybugDB file" : "Neo4j"}) and get rows back. Use it to VERIFY what a workflow's graph/* steps actually wrote — count nodes/edges by type, read back exact properties, check edge fan-out — or to inspect what this server keeps in its graph. ` +
              "Writes (CREATE/MERGE/SET/DELETE/…, apoc.*, and COPY/LOAD/INSTALL) are rejected; write through the graph/* steps. " +
              `Conventions: ${graphConventions(deps.graph)} ` +
              "Output is capped: rows (default 100), long strings truncated, embedding vectors collapsed. Prefer aggregates (count, collect(DISTINCT …)) and LIMIT over dumping nodes. " +
              "Returns { columns, rows, rowCount, truncated, elapsedMs } or { error }. In a workflow, the graph/query step runs the same read.",
            inputSchema: z.object({
              cypher: z.string().describe("A read-only Cypher query, e.g. \"MATCH (n:Concept {namespace: $ns}) RETURN count(n) AS n\"."),
              params: z
                .record(z.string(), z.any())
                .optional()
                .describe("Query parameters referenced as $name in the cypher, e.g. { ns: \"default\" }. Prefer params over string interpolation."),
              maxRows: z
                .number()
                .int()
                .positive()
                .max(1000)
                .default(100)
                .describe("Row cap (default 100, max 1000). When exceeded, truncated:true — narrow the query rather than raising this."),
            }),
            execute: async ({ cypher, params, maxRows }) => {
              try {
                // Lazy so embedders that never call it don't load neo4j-driver here.
                const { readQuery } = await import("../graph/query.js");
                return await readQuery(builderGraph!, cypher, {
                  params: coerceJsonArg(params) as Record<string, unknown> | undefined,
                  maxRows,
                });
              } catch (e) {
                return { error: e instanceof Error ? e.message : String(e) };
              }
            },
          }),
        }
      : {}),

    // graph_get: the `graph/graph-get` STEP as a chat tool — its input schema
    // and its run(), so a read here and a read in a workflow cannot differ.
    // How the builder opens a page of the knowledge graph (a Concept's docs
    // and its children) without run_step's run wrapper. Same gate as
    // graph_query.
    ...(deps.graph && deps.registry[GRAPH_GET_STEP]
      ? {
          graph_get: tool({
            description:
              "Read ONE node of the knowledge graph: by `ref_id`, or by `node_type` + `name` (an exact lookup, never a search — for types keyed by name, e.g. a Concept). " +
              "Returns { ref_id, node_type, name, properties, edges } — `edges` is { EDGE_TYPE: count }, how connected the node is, not the nodes themselves. " +
              'Pass `children` (an edge type, e.g. "PARENT_OF") to also get the nodes it points to along that edge, each { ref_id, node_type, name, description }, sorted by name: a Concept and its table of contents in one call. Open a child the same way, by its ref_id. ' +
              `A miss or a bad argument comes back as a plain message. This is the ${GRAPH_GET_STEP} step: a workflow reads the graph with it.`,
            inputSchema: deps.registry[GRAPH_GET_STEP]!.input as z.ZodType<Record<string, unknown>>,
            execute: async (input) => {
              const def = deps.registry[GRAPH_GET_STEP]!;
              const cfg = def.input.safeParse(input ?? {});
              if (!cfg.success) return { error: `invalid input: ${cfg.error.message}` };
              try {
                return await def.run(cfg.data, { runId: "", path: "graph_get", scope: {}, input: undefined, emit: async () => {}, services: builderServices });
              } catch (e) {
                return { error: e instanceof Error ? e.message : String(e) };
              }
            },
          }),
        }
      : {}),

    // graph_walk: the graph/walk step as a chat tool, streaming each hop as a
    // preliminary result (walk-tool.ts). Same gate as graph_query, plus
    // GRAPH_WALK_TOOL_ENABLED (off for now).
    ...(GRAPH_WALK_TOOL_ENABLED && deps.graph
      ? {
          graph_walk: graphWalkTool({
            reader: builderGraph!.reader,
            // As graph/walk's run(): Gemini Decision where Google can answer,
            // else jev when TYPESAFE_AI_API_KEY is set, else
            // the deployment's language model — keys via the secrets capability.
            evaluate:
              deps.walkEvaluate ??
              (async ({ model, abortSignal }) => {
                const em = await resolveEvaluationModel({
                  model,
                  secrets: (deps.services as { secrets?: NonNullable<Parameters<typeof resolveEvaluationModel>[0]>["secrets"] } | undefined)?.secrets,
                  fallback: { model: bootEnv()["STRUT_LLM_MODEL"], provider: bootEnv()["STRUT_LLM_PROVIDER"] },
                });
                return { evaluate: modelEvaluate(em.model, { abortSignal }), name: em.name };
              }),
          }),
        }
      : {}),

    // web_search + web_fetch (the same pair the agent step ships) — for
    // reading API docs while authoring adapters. Built by the host per turn
    // for the chat's provider (createWebTools); absent → not offered.
    ...((deps.webTools ?? {}) as Record<string, any>),
  }, deps.toolResultMaxChars, deps.documentMaxChars);
}
