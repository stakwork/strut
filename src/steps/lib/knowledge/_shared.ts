import { isFirstParty, workflowOf, type StepContext } from "../../../core.js";
import { jobRoot, readJobRecord, type JobBudget, type JobsCapability } from "../../../jobs.js";
import { pageCall } from "../../../run-step.js";
import { isAdminPage, sealedCaller } from "../../../sealed.js";
import type { TrialsCapability } from "../../../trials.js";
import type { GraphBackend } from "../../../graph/backend.js";
import type { Proposal } from "../../../proposals.js";
import { boundsOf, graphFor, readsNamespace } from "../../../graph/scope.js";
import type { KnowledgeCapability } from "../../../knowledge.js";

/**
 * The `knowledge/*` steps are the Knowledge door as registry steps
 * (src/knowledge.ts): what a workflow that tends the Concept tree is granted,
 * and no workflow of ordinary work is. Thin over `ctx.services.knowledge`,
 * which the standard server sets wherever the claims layer is on.
 *
 * The capability reads the graph as it is, past any reader's list
 * (`graph/scope.ts`). So each step asks first whether ITS CALLER may read
 * the namespace the tree is kept in, the graph's own, and shows nothing the
 * caller's typed reads would not: on a personal strut an app's page reads
 * `shared` alone, and is refused here.
 */
export function requireKnowledge(ctx: StepContext | undefined, step: string): KnowledgeCapability {
  const services = ctx?.services as { knowledge?: KnowledgeCapability } | undefined;
  if (!services?.knowledge) throw new Error(`${step} needs the claims layer (ctx.services.knowledge): a strut server on a graph, with claims on`);
  requireTree(ctx, step);
  return services.knowledge;
}

/** Refused unless the caller may read the graph's own namespace, where the
 *  Concept tree is kept (above). */
export function requireTree(ctx: StepContext | undefined, step: string): void {
  const services = ctx?.services as { graph?: GraphBackend } | undefined;
  if (services?.graph) {
    const view = graphFor(services.graph, ctx);
    const bounds = boundsOf(view);
    if (bounds && !readsNamespace(bounds.list, view.namespace, view.namespace)) {
      throw new Error(`${step}: this caller may not read "${view.namespace}", where the Concept tree is kept${ctx?.app ? " (an app's page reads only what an app may)" : ""}`);
    }
  }
}

/** The answer to a page step's call that would write where a Concept's text
 *  comes from (`unique_source_id`, the stamp a seeder or a package's install
 *  writes), or undefined: a Concept with one is taken as git's, which nothing
 *  here may claim of a page. `fields` are the attributes the call names. */
export function stampRefused(fields: Iterable<string | undefined>): Record<string, unknown> | undefined {
  if (![...fields].includes("unique_source_id")) return undefined;
  return { status: "refused", note: "Nothing written: unique_source_id says which file in git a Concept's text comes from, and only what installs that file writes it. Leave it out." };
}

/** The trials and tests of the pages (src/trials.ts), for a caller that may read the tree. */
export function requireTrials(ctx: StepContext | undefined, step: string): TrialsCapability {
  const services = ctx?.services as { trials?: TrialsCapability } | undefined;
  if (!services?.trials) throw new Error(`${step} needs the claims layer (ctx.services.trials): a strut server on a graph, with claims on`);
  requireTree(ctx, step);
  return services.trials;
}

export { isAdminPage, sealedCaller };

/**
 * Refused unless the call is strut's own page's, shown to an ADMIN of this
 * server, made by the page itself (as `knowledge/cycles` and
 * `proposal/decide` ask): what puts a wording on a Concept. Never a
 * workflow, an agent's tool, a member's page or a model-written one: a
 * Concept's words are an agent's rules.
 */
export function requireAdminPage(
  ctx: StepContext | undefined,
  step: string,
  what = "runs a Concept's checks or changes what it is held to",
): void {
  if (!isAdminPage(ctx)) {
    throw new Error(`${step} is an admin's: only strut's own page, shown to an admin of this server, ${what}`);
  }
}

/** The budget of the job the run spends (src/jobs.ts `budgetUsd`), READ:
 *  undefined for a run with no job, a job with no budget, or one whose
 *  budget cannot be read. A job is budgeted only when this answers. */
export async function budgetOf(ctx: StepContext | undefined): Promise<JobBudget | undefined> {
  const id = ctx?.budgetJob;
  const jobs = (ctx?.services as { jobs?: Pick<JobsCapability, "budget"> } | undefined)?.jobs;
  if (!id || !jobs?.budget) return undefined;
  return jobs.budget(id).catch(() => undefined);
}

/**
 * What starts spending — cases, trials, tests, a sample's read — is an
 * admin's page's, or a run's whose job has a budget that was read (never
 * just a job: `ctx.budgetJob` names every job's run), or a proposal the
 * person accepted. Never a trial's own run. Separate from who reads sealed claims (`sealedCaller`).
 */
export async function requireAdminOrBudget(ctx: StepContext | undefined, step: string): Promise<{ budgeted: boolean }> {
  if (ctx?.trial) throw new Error(`${step} is refused inside a trial`);
  if (isAdminPage(ctx)) return { budgeted: !!(await budgetOf(ctx)) };
  // A proposal the person accepted (a new check a job asked for on a card)
  // is their own yes, which a budget only stands in for.
  if (ctx?.proposal) {
    await noteEvalJob(ctx);
    return { budgeted: !!(await budgetOf(ctx)) };
  }
  if (await budgetOf(ctx)) {
    await noteEvalJob(ctx);
    return { budgeted: true };
  }
  throw new Error(`${step} is an admin's, or a budgeted job's: only strut's own page shown to an admin, or a run whose job has a budget (budgetUsd), may call it`);
}

/**
 * Who may keep a past job as a test (knowledge/keep-job): it adds a case and
 * runs nothing, so besides those who may give cases at all (an admin's
 * page, a budgeted job, an accepted proposal), the job's OWN person may, on
 * strut's own page (Jamie: a page's own call, never a run inside it).
 */
export async function requireKeeper(ctx: StepContext | undefined, step: string, job: string): Promise<void> {
  if (ctx?.trial) throw new Error(`${step} is refused inside a trial`);
  if (isAdminPage(ctx) || ctx?.proposal || (await budgetOf(ctx))) return;
  if (ctx?.app && isFirstParty(ctx.app) && pageCall(ctx) && ctx.actor) {
    const rec = await readJobRecord(jobRoot(dataDirOf(ctx), job)).catch(() => null);
    if (rec && (rec.createdBy === ctx.actor || rec.actors?.includes(ctx.actor))) return;
  }
  throw new Error(`${step} is the job's own person's, on strut's own page, or an admin's`);
}

/**
 * In a job's turn, ask strut to FOLLOW UP what a step just started
 * (src/follow-ups.ts): strut reads `look` until it says `settled`, then sends
 * the job one turn with that answer, so its agent ends its turn instead of
 * waiting. What the step adds to its own answer: nothing where there is no
 * job. A refusal is said, not thrown: what was started runs either way.
 */
export async function tellJob(ctx: StepContext, ask: { id: string; look: { type: string; input: unknown }; limitMinutes: number }): Promise<{ followUp?: boolean; note?: string }> {
  const followUp = (ctx.services as { jobs?: JobsCapability } | undefined)?.jobs?.followUp;
  if (!ctx.job || !followUp) return {};
  try {
    await followUp({ job: ctx.job, runId: ctx.runId, everySeconds: 60, ...ask });
    return { followUp: true };
  } catch (err) {
    return { followUp: false, note: `strut will not send this job the result (${err instanceof Error ? err.message : String(err)}): read it with ${ask.look.type}` };
  }
}

/** The server's data folder, as a step reads it. */
function dataDirOf(ctx: StepContext | undefined): string {
  const dir = (ctx?.services as { dataDir?: string } | undefined)?.dataDir;
  if (!dir) throw new Error("this step needs the server's data folder (ctx.services.dataDir)");
  return dir;
}

/** Who a proposal a step makes is by: the run (or, applying an accepted
 *  proposal, the run that proposed that one). Never a branch: what these
 *  steps propose is main's. */
export function proposerOf(ctx: StepContext): Proposal["by"] {
  if (ctx.proposal) return { workflow: ctx.proposal.by.workflow, runId: ctx.proposal.by.runId, path: ctx.path, ...(ctx.actor ? { actor: ctx.actor } : {}) };
  return {
    workflow: workflowOf(ctx),
    runId: ctx.runId,
    path: ctx.path,
    ...(ctx.job ? { job: ctx.job } : {}),
    ...(ctx.actor ? { actor: ctx.actor } : {}),
    ...(ctx.principal ? { principal: ctx.principal } : {}),
  };
}

/**
 * A job that touches a Concept's checks — reads them, gives a claim cases,
 * runs a trial or a test — works on evals from then on: its runs read the
 * graph with raw queries off (src/runner.ts `bindTrial`), so the rubric an
 * eval's sealed claims hold is never read around the typed reads, from its
 * first touch rather than its first graded trial. Strut's admin page and a
 * sealed harness are no job that optimizes.
 */
export async function noteEvalJob(ctx: StepContext | undefined): Promise<void> {
  if (!ctx || isAdminPage(ctx) || sealedCaller(ctx)) return;
  const trials = (ctx.services as { trials?: Partial<Pick<TrialsCapability, "markEval">> } | undefined)?.trials;
  if (!trials?.markEval) return;
  for (const job of new Set([ctx.job, ctx.budgetJob])) if (job) await trials.markEval(job);
}
