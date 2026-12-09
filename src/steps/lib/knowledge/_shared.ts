import { isFirstParty, workflowOf, type StepContext } from "../../../core.js";
import { pageCall } from "../../../run-step.js";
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

/** The trials and tests of the pages (src/trials.ts), for a caller that may read the tree. */
export function requireTrials(ctx: StepContext | undefined, step: string): TrialsCapability {
  const services = ctx?.services as { trials?: TrialsCapability } | undefined;
  if (!services?.trials) throw new Error(`${step} needs the claims layer (ctx.services.trials): a strut server on a graph, with claims on`);
  requireTree(ctx, step);
  return services.trials;
}

export function isAdminPage(ctx: StepContext | undefined): boolean {
  const app = ctx?.app;
  return !!app && isFirstParty(app) && app.admin === true && pageCall(ctx!);
}

/** True when the caller is a budgeted job running outside a trial
 *  (`plans/experiments.md` Q1 ruling; Contract §2). */
export function isBudgetedJob(ctx: StepContext | undefined): boolean {
  return Boolean(ctx?.budgetJob) && !ctx?.trial;
}

/**
 * Refused unless the call is strut's own page's, shown to an ADMIN of this
 * server, made by the page itself (as `knowledge/cycles` and
 * `proposal/decide` ask): what runs a Concept's checks, tests a change to it
 * and puts a wording on it. Never a workflow, an agent's tool, a member's
 * page or a model-written one: a trial spends, and a Concept's words are an
 * agent's rules.
 */
export function requireAdminPage(ctx: StepContext | undefined, step: string): void {
  if (!isAdminPage(ctx)) {
    throw new Error(`${step} is an admin's: only strut's own page, shown to an admin of this server, runs a Concept's checks or changes what it is held to`);
  }
}

/**
 * Refused unless the caller is strut's own admin page OR a budgeted job
 * outside a trial (`isAdminPage(ctx) || (Boolean(ctx?.budgetJob) && !ctx?.trial)`).
 * Always refused inside `ctx.trial` — a solver inside a trial may never invoke
 * trial/experiment management steps.
 */
export function requireAdminOrBudgetedJob(ctx: StepContext | undefined, step: string): void {
  if (ctx?.trial) {
    throw new Error(`${step} is refused inside a trial`);
  }
  if (isAdminPage(ctx) || isBudgetedJob(ctx)) return;
  throw new Error(`${step} is an admin's: only strut's own page shown to an admin, or a budgeted job outside a trial, may call it`);
}

/**
 * Refused unless the caller may read sealed Claims (`includeSealed: true`,
 * Contract §1): admin app screens (`strut/knowledge` shown to an admin) or
 * budgeted jobs outside a trial (`ctx.budgetJob && !ctx.trial`). Never inside
 * a trial — a solver may never read its own sealed rubric.
 */
export function requireIncludeSealed(ctx: StepContext | undefined, step: string): void {
  if (ctx?.trial) {
    throw new Error(`${step}: includeSealed is refused inside a trial — a solver may never read sealed claims`);
  }
  if (isAdminPage(ctx) || isBudgetedJob(ctx)) return;
  throw new Error(`${step}: includeSealed is allowed only for an admin page or a budgeted job outside a trial`);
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
