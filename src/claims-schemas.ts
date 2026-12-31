/**
 * Zod shapes for the claim / check authoring surfaces — shared by the chat
 * builder's tools (`ai/tools.ts`) and their `meta/*` twins, so both doors
 * describe a check the same way. The descriptions are the model-facing docs.
 */
import { z } from "zod";
import { nodeOfSubject } from "./graph/claims.js";
import { webFixtureSchema, WEB_FIXTURES_MAX } from "./case-web.js";
import { graphSeedSchema } from "./graph-seed.js";

export const subjectSchema = z
  .object({
    kind: z
      .enum(["step", "workflow", "job"])
      .describe(
        "A job claim says what the work must deliver; a step or workflow claim, how it behaves on every run.",
      ),
    name: z.string().describe("Workflow name, custom step type, or job id."),
  })
  .describe("What the claim is about, by name, never a version.");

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
        "Step that runs it: `exec` (a script, free, preferred; config { cmd, args?, script?, cwd? }), a custom step, `llm` or `agent` (a model's judgment: costs money, counts as asserted), or `subflow` (config { workflow, version?, input }). Omit for an external check and give `description`.",
      ),
    config: z
      .record(z.string(), z.any())
      .optional()
      .describe(
        "The step's config, templated over what it checks. A run: `{{ input.output.* }}`, `{{ input.input.* }}` (its config, or the workflow's input), `{{ input.params.* }}`, `{{ input.error.message }}`, `{{ input.artifactsDir }}` (its files), `{{ input.runId }}`. A job: `{{ input.dir }}`, `{{ input.urls.<kind> }}`, `{{ input.artifacts }}`, `{{ input.repos }}`, `{{ input.text }}` (the reply). Publish: `{{ input.source }}` or `{{ input.yaml }}`. Return { supports, content, locator?: { url?, path?, start_time?, end_time? } }: supports false on failure, never throw. An exec without JSON passes on exit 0.",
      ),
    name: z.string().optional().describe("Short label."),
    description: z
      .string()
      .optional()
      .describe("What it observes. Required for an external check: what to look at, and why code can't."),
    when: z
      .enum(["run", "publish"])
      .optional()
      .describe("`run` (default): each run. `publish`: each new version, over its source."),
    policy: z
      .enum(["always", "on_change", "sample", "manual"])
      .optional()
      .describe(
        "`always` (default for code): every run. `on_change` (default otherwise): when the subject or check changed, or evidence is missing or past freshnessDays. `sample`: a sampleRate share of runs. `manual`: only on an explicit verify. On a job: `manual` by default, `on_change` once per turn, no `sample`.",
      ),
    freshnessDays: z.number().int().positive().optional().describe("on_change: oldest evidence to trust, in days (default 7)."),
    sampleRate: z.number().gt(0).lte(1).optional().describe("sample: fraction of runs."),
  })
  .describe("A step check ({ type, config }) or an external check ({ description }).");

export const claimSpecSchema = z.object({
  text: z
    .string()
    .describe("One plain sentence on how the subject should behave: the end state, not the mechanism or its output schema."),
  checks: z.array(checkSpecSchema).min(1).describe("If code can't check it, one external check."),
});

/** A claim as a person's door (POST /claims) and a workflow's own `claims:`
 *  block take it: `sealed` too — an eval's claim, which no AI caller reads
 *  or writes (src/sealed.ts `sealedCaller`), so never in the meta surface's
 *  tools. A block may seal one only in a sealed workflow of this server's. */
export const sealableClaimSpecSchema = claimSpecSchema.extend({
  sealed: z.boolean().optional().describe("An eval's claim, hidden from all but an admin and a sealed workflow."),
});

export const claimsArgSchema = z
  .array(claimSpecSchema)
  .optional()
  .describe(
    "Claims on how this should behave, with their checks, written in the same call as the code. Only adds: an active claim's exact text is skipped; reword or remove with edit-claim or retire-claim. A workflow's YAML may carry them as `claims:` instead.",
  );

/** The `claims:` block of a workflow YAML — the publish arg's shape, in
 *  the file, where a sealed workflow may seal one (`sealableClaimSpecSchema`). */
export const claimsBlockSchema = z.array(sealableClaimSpecSchema).optional();
export type ClaimsBlock = NonNullable<z.infer<typeof claimsBlockSchema>>;

/** One CASE of a claim on a Concept (src/trials.ts, plans/claim-trials.md
 *  §3): a workflow, one input to it, and optional `params` overrides. A trial
 *  runs it as a fresh run, and the claim judges what the run did. */
/** Secrets by name: a name a secret may have, and its value. */
const SECRETS = z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string());

/** A case's `start`: what the fresh strut it runs in holds. */
export const caseStartSchema = z.object({
  packages: z.array(z.string().min(1)).default([]).describe("Packages to install first, as package/install refs (`file:<dir>` or a git URL)."),
  web: z
    .array(webFixtureSchema)
    .max(WEB_FIXTURES_MAX)
    .optional()
    .describe("What its runs' web requests get (src/case-web.ts): each fixture answers its URL; any other page of a site they name answers 404; other sites are the real web."),
  secrets: SECRETS.optional().describe("The deployment's secrets its runs read, by name: test values, never real ones. The server's model keys stay its own."),
  graph: graphSeedSchema.optional().describe("Nodes and edges in its graph before the work starts (src/graph-seed.ts): each node its type and values, each edge two of them by the seed's ids."),
});

/** A case's `person`: who the work is for (specs/EVAL_SPEC.md §3). Its
 *  runs act as them, with their own `secrets`; with `knows`, a stand-in
 *  plays them between turns. What they know never reaches the work. */
export const casePersonSchema = z.object({
  knows: z.string().min(1).optional().describe("What they want and know beyond their ask, and how they'd correct work that misses it. Never shown to the work. Without it they say nothing between turns."),
  turns: z.number().int().min(1).max(5).optional().describe("Most replies they give before the checks judge (default 3)."),
  secrets: SECRETS.optional().describe("Their own secrets, by name (what a package step reads as `secrets.own`, and what a run of theirs reads first): test values, never real ones."),
  approves: z
    .union([z.boolean(), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("The cards they say yes to the moment the work asks, as the sample's admin: every one (default), none (false: each is held), or those of these step types (globs)."),
});

export const caseSchema = z.object({
  workflow: z.string().min(1).describe("Workflow to run."),
  input: z.record(z.string(), z.any()).describe("The workflow's input."),
  params: z.record(z.string(), z.any()).optional().describe("Overrides of the workflow's params (narrower grants only)."),
  cut: z.string().refine((s) => !Number.isNaN(Date.parse(s)), "an ISO time").optional().describe("For a past job's case: when it was asked (ISO time). Its runs see the workspace as it was then."),
  pages: z.array(z.string().min(1)).optional().describe("Pages the case read; its runs add theirs. A page-change test runs it only if it read a changed page."),
  read: z.array(z.string().min(1)).optional().describe("With `cut`: pages the job's turn was handed or opened, never ones it wrote. Runs read them as they are now."),
  start: caseStartSchema.optional().describe("Run it in a fresh strut holding only these. Absent: here."),
  person: casePersonSchema.optional().describe("Who the work is for: its runs act as them, with their own secrets, and with `knows` a stand-in answers each reply until the work is what they want. Only with `start`."),
});
export type Case = z.infer<typeof caseSchema>;

/** A package's CLAIM SET (`claims/<name>.yaml`; a task set's task, plans/
 *  datasets-and-training.md item 1): claims about a workflow the package
 *  does not ship (strut's `job`), and the cases that test every one of them.
 *  `sealed` keeps them from the work (specs/EVAL_SPEC.md §6): no YAML a run
 *  reads holds them. Its checks judge its cases alone, so a check's policy
 *  is `manual`, the default here. */
export const claimSetSchema = z
  .object({
    workflow: z.string().min(1),
    sealed: z.boolean().optional(),
    cases: z
      .array(
        z
          .object({ input: caseSchema.shape.input, params: caseSchema.shape.params, start: caseSchema.shape.start, person: caseSchema.shape.person })
          .strict()
          .refine((c) => !c.person || !!c.start, { message: "a case with a person starts fresh: give it start" }),
      )
      .min(1),
    claims: z
      .array(
        claimSpecSchema
          .extend({ checks: z.array(checkSpecSchema.refine((k) => !k.policy || k.policy === "manual", { message: "a claim set's checks judge its cases alone: policy manual" })).min(1) })
          .strict(),
      )
      .min(1),
  })
  .strict();
/** A claim set as the package reads it, and the file it came from. */
export type ClaimSet = z.infer<typeof claimSetSchema> & { path: string };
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
