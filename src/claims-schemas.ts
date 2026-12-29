/**
 * Zod shapes for the claim / check authoring surfaces — shared by the chat
 * builder's tools (`ai/tools.ts`) and their `meta/*` twins, so both doors
 * describe a check the same way. The descriptions are the model-facing docs.
 */
import { z } from "zod";
import { nodeOfSubject } from "./graph/claims.js";

export const subjectSchema = z
  .object({
    kind: z
      .enum(["step", "workflow", "job"])
      .describe(
        "What the claim is about: a custom step type, a published workflow, or a JOB — one piece of work across its turns (its version is the turn: the job's newest run). A job claim says what the WORK must deliver (\"the settings page renders\"); a step or workflow claim says how the TEMPLATE behaves on every run.",
      ),
    name: z.string().describe("Workflow name, custom step type (e.g. 'clip/compute-times'), or the job id."),
  })
  .describe("A claim's subject — the STABLE identity, never a version: the claim applies to whatever version is active when a run is verified (for a job, to its newest turn).");

/**
 * A subject at a door that keeps the Concept tree (the `/claims` routes):
 * the kinds above, and a CONCEPT — a page of the knowledge graph, by its
 * exact name. The doors of ordinary work are not offered that kind: the
 * builder's tools and their `meta/*` twins take `subjectSchema`. A claim
 * about a Concept says what the work of every run that opened the page must
 * look like, so it is written where the tree is tended, never in passing
 * (`ClaimActor.concepts`, claims-authoring.ts). Its check reads the RUN that opened the page, as
 * a workflow's check does, plus `{{ input.concept }}`, `{{ input.concepts }}`
 * (every page the run opened, by name), `{{ input.dir }}` (the run's files:
 * its job's directory, else its artifacts) and `{{ input.job }}`; a check
 * that does not apply to the run returns no `supports`, and nothing is
 * recorded.
 */
export const personSubjectSchema = z
  .object({
    kind: z.enum(["step", "workflow", "job", "concept", "node"]),
    name: z.string(),
  })
  .refine((s) => s.kind !== "node" || nodeOfSubject(s.name) !== null, {
    message: "a node's name is <Type>/<name>, of a package's type",
    path: ["name"],
  });

/**
 * A subject to READ the claims of (`GET /claims`): the kinds above, an
 * APP, whose claims are its journeys (plans/journey-claims.md), and a NODE
 * a package keeps, named `<Type>/<name>` (a workspace: `Workspace/stadeum`),
 * whose claims are the journeys strut played for it
 * (plans/workspace-journey-claims.md). No door writes a claim about either:
 * an app's is recorded from its `journeys/*.yaml` when it is published, at
 * boot, and before its journeys are played (`reconcileAppClaims`); a node's
 * when its journeys are played (`reconcileNodeClaims`).
 */
export const readSubjectSchema = z
  .object({
    kind: z.enum(["step", "workflow", "job", "concept", "app", "node"]),
    name: z.string(),
  })
  .refine((s) => s.kind !== "node" || nodeOfSubject(s.name) !== null, { message: "a node's name is <Type>/<name>, of a package's type", path: ["name"] });

export const checkSpecSchema = z
  .object({
    type: z
      .string()
      .optional()
      .describe(
        "Registry step that RUNS the check: `exec` (a script — free, observed; prefer it. Config is { cmd, args?, script?, cwd? } — see get_step(\"exec\"); set cwd: \"{{ input.artifactsDir }}\" to work on the files the run produced), a custom step, `llm` / `agent` (a judgment — costs money, recorded as asserted), or `subflow` (a whole workflow, for anything bigger than a one-liner: config = { workflow, version?, input }). OMIT for an EXTERNAL check — one code cannot run — and give `description` instead.",
      ),
    config: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "That step's config. The observed subject IS the check's input: `{{ input.output.* }}` is the step's output, `{{ input.input.* }}` its resolved config (for a workflow: the run's input, with `{{ input.params.* }}` beside it), `{{ input.error.message }}` when it failed, plus `{{ input.runId }}`, `{{ input.path }}`, `{{ input.artifactsDir }}`. A JOB check reads the job's STATE instead: `{{ input.dir }}` (its directory — an exec's cwd), `{{ input.urls.<kind> }}` (the address of what it holds: `{{ input.urls.pod }}/settings`), `{{ input.artifacts }}` (its current deliverables), `{{ input.holds }}`, `{{ input.repos }}`, `{{ input.output }}` / `{{ input.text }}` (the turn's reply), `{{ input.runId }}` (the turn). A `publish` check reads `{{ input.source }}` (step) / `{{ input.yaml }}` (workflow). The check must RETURN { supports: boolean, content: string, locator?: { path?, start_time?, end_time?, url? } } — never throw on a failed assertion, return supports:false. A bare `exec` with no JSON on stdout maps from its exit code (0 = supports) with the output tail as content.",
      ),
    name: z.string().optional().describe("Short label, e.g. 'stt fuzzy-match'. Defaults to the step type."),
    description: z
      .string()
      .optional()
      .describe("What the check observes. REQUIRED for an external check: what to look at, and why code cannot check it."),
    when: z
      .enum(["run", "publish"])
      .optional()
      .describe("`run` (default): fires on an execution of the subject. `publish`: fires when a new version is published, over its source — for lints."),
    policy: z
      .enum(["always", "on_change", "sample", "manual"])
      .optional()
      .describe(
        "When a run check fires. `always`: every verified run, at most once a minute per version of the subject (default for free code checks — coverage comes from inputs). `on_change`: when the subject's version (or the check's own code) changed, it has no evidence yet, or its evidence is older than freshnessDays (default for llm/agent checks and external checks). `sample`: a sampleRate fraction of runs. `manual`: only on verify_run. On a JOB `manual` is the default whatever the check (the work is verified when it is said to be ready — meta/verify-job, or a person's Verify), `on_change` means once per turn, and `sample` is refused.",
      ),
    freshnessDays: z.number().int().positive().optional().describe("For on_change: re-run when the latest evidence is older than this (default 7) — catches environment drift."),
    sampleRate: z.number().gt(0).lte(1).optional().describe("For sample: fraction of runs, in (0, 1]."),
  })
  .describe("One instrument that can test the claim: a step check ({ type, config }) or an external check ({ description }).");

export const claimSpecSchema = z.object({
  text: z
    .string()
    .describe("ONE plain sentence about how the subject should BEHAVE — not its mechanism, and never its output schema restated. Describes the desired end state of a process. (e.g. 'The clip's audio contains the requested quote', 'Fetches only the requested caption languages', 'The file was downloaded from youtube', 'This is a valid birthday for this person')."),
  checks: z.array(checkSpecSchema).min(1).describe("At least one check. If code cannot check it, one external check saying what to look at and why."),
});

/** A claim as a person's door (POST /claims) and a workflow's own `claims:`
 *  block take it: `sealed` too — an eval's claim, which no AI caller reads
 *  or writes (src/sealed.ts `sealedCaller`), so never in the meta surface's
 *  tools. A block may seal one only in a sealed workflow of this server's. */
export const sealableClaimSpecSchema = claimSpecSchema.extend({
  sealed: z.boolean().optional().describe("An eval's claim: its text, checks and evidence hidden from every caller but an admin and a sealed workflow."),
});

export const claimsArgSchema = z
  .array(claimSpecSchema)
  .optional()
  .describe(
    "The contract: claims about how this should behave, each with its checks. Author them IN THE SAME CALL as the code, before the first run. This arg only ever ADDS — a claim whose text exactly matches an active one is skipped, so republishing with the same list is a no-op; reword with edit_claim, remove with retire_claim. A workflow may instead carry the same list as a top-level `claims:` block in its YAML (the contract then travels with the file: seeded, exported, versioned); the two are merged by text.",
  );

/** The `claims:` block of a workflow YAML — the publish arg's shape, in
 *  the file, where a sealed workflow may seal one (`sealableClaimSpecSchema`). */
export const claimsBlockSchema = z.array(sealableClaimSpecSchema).optional();
export type ClaimsBlock = NonNullable<z.infer<typeof claimsBlockSchema>>;

/** One CASE of a claim on a Concept (src/trials.ts, plans/claim-trials.md
 *  §3): a workflow, one input to it, and optional `params` overrides. A trial
 *  runs it as a fresh run, and the claim judges what the run did. */
/** A case's `start`: what the fresh strut it runs in holds. */
export const caseStartSchema = z.object({
  packages: z.array(z.string().min(1)).default([]).describe("Packages installed in it first, each a ref `package/install` takes (`file:<dir>`, a git URL)."),
});

/** A case's `person`: who the work is for, played by a stand-in between its
 *  turns (specs/EVAL_SPEC.md §3). What they know never reaches the work. */
export const casePersonSchema = z.object({
  knows: z.string().min(1).describe("What the person wants and knows, beyond what they asked: what they would answer, and how they would correct work that misses it. Never shown to the work."),
  turns: z.number().int().min(1).max(5).optional().describe("The most times they answer the work's reply before its checks judge it (default 3)."),
});

export const caseSchema = z.object({
  workflow: z.string().min(1).describe("The workflow the case runs, by name."),
  input: z.record(z.string(), z.any()).describe("That workflow's input for this case, e.g. { prompt: \"Can you use bash?\" }."),
  params: z.record(z.string(), z.any()).optional().describe("Optional overrides for the workflow's `params` knobs (narrower grants only)."),
  cut: z.string().refine((s) => !Number.isNaN(Date.parse(s)), "an ISO time").optional().describe("A past job's case: when that job was asked (ISO). Its runs see the jobs, Recent Work and repositories as they were then."),
  pages: z.array(z.string().min(1)).optional().describe("The pages the case read: a past job's, those that job read, and every case adds those its runs read. A test of a page change runs it only when it read a changed page; a case that has never run, written by hand, always runs."),
  read: z.array(z.string().min(1)).optional().describe("With a `cut`: the pages that job's own turn was handed or opened, never one it wrote. Its runs read them as they are now, and a run that could not read one is not started."),
  start: caseStartSchema.optional().describe("Run it in a FRESH strut that holds only these, its checks there too (specs/EVAL_SPEC.md §3); absent: here."),
  person: casePersonSchema.optional().describe("Who the work is for: after each turn, a stand-in for them reads the reply and answers it, or says nothing once the work is what they want; each answer is the next turn's message. Only with `start`, so the work cannot read what they know."),
});
export type Case = z.infer<typeof caseSchema>;
/** Who a case's work is for (`Case.person`). */
export type CasePerson = z.infer<typeof casePersonSchema>;
/** What a fresh case starts from. */
export type CaseStart = z.infer<typeof caseStartSchema>;

/** The `claims:` block of a Concept PAGE's front matter: the rules its
 *  readers are held to, and the cases that test each, shipped with the page
 *  (strut's own pages, a package's). Each claim is its sentence, the
 *  `workflow` its cases run, the `cases`, each that workflow's input, and
 *  its `checks`, the same list a workflow's `claims:` block takes; without
 *  them the standard check (`concept-check`, a model reading the work). */
const pageClaimsSchema = z.array(
  z
    .object({
      text: z.string().min(1),
      workflow: z.string().min(1).optional(),
      cases: z.array(z.record(z.string(), z.any())).optional(),
      checks: z.array(checkSpecSchema).min(1).optional(),
    })
    .refine((c) => !c.cases?.length || !!c.workflow, { message: "a claim with cases names the workflow they run" }),
);

/** A claim a page's file carries: its sentence, its cases, and the checks
 *  it names (none: the standard check). */
export interface PageClaim {
  text: string;
  cases: Case[];
  checks?: Array<z.infer<typeof checkSpecSchema>>;
}

/** A page's `claims:` block, read: null when it is not one. */
export function readPageClaims(raw: unknown): PageClaim[] | null {
  const r = pageClaimsSchema.safeParse(raw);
  if (!r.success) return null;
  return r.data.map((c) => ({
    text: c.text.trim(),
    cases: (c.cases ?? []).map((input) => ({ workflow: c.workflow!, input })),
    ...(c.checks?.length ? { checks: c.checks } : {}),
  }));
}

export const CLAIMS_OFF = "Claims need a graph (this server keeps workflows and steps on the filesystem).";
