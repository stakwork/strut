/**
 * Claim + check authoring — one policy layer behind BOTH doors
 * (`plans/claims.md` §2): the chat builder's tools and the `meta/*` twins an
 * in-workflow author gets. `graph/claims-writer.ts` keeps the graph's
 * invariants; this decides what a given AUTHOR may write:
 *
 *   - a check spec is validated before anything is written: the step type
 *     exists, the config is JSON, enums and ranges hold, an external check
 *     says what to look at;
 *   - defaults are applied at write time, so the node is self-describing:
 *     `run_when: run`; `policy: always` for a code check, `on_change` for
 *     one PRESUMED PAID (an `agent` / `llm` step anywhere in the check
 *     closure, or a closure that cannot be resolved) and for an external
 *     check, where it paces the question (a person's time is the cost). On
 *     a JOB subject (plans/job-claims.md §5) `manual` is the default
 *     whatever the step — the work is verified when it is said to be ready
 *     — and `sample` is refused: a job has turns, not a stream of runs. A
 *     CONCEPT's checks take a template's defaults (they fire on each run
 *     that opened its page); `when: publish` is refused on a job and on a
 *     Concept, neither of which is published;
 *   - a job must be ON FILE (a record with a run) before a claim is written
 *     about it, and its `StrutJob` node is upserted from the record then
 *     (`ensureJobNode`): the projector writes it at run END, and the work
 *     agent authors during its first turn (plans/job-claims.md §1). A job
 *     is an instance nobody published, so the ownership rule below does not
 *     apply to it: whoever reaches the surface may state what it must
 *     deliver;
 *   - FIXED POINT 1 — a `scoped` actor (the meta surface) edits, retires and
 *     detaches only claims it stamped (`Claim.speaker_name`) and checks it
 *     stamped (`Check.publisher`), may ADD a check only to a claim it
 *     stamped, and may attach claims only to subjects it published. An
 *     always-passing check hung on a seeded contract line would otherwise
 *     read as `supported` whenever the real check was skipped. ONE
 *     exception, ruled (plans/job-claims.md §1): on a JOB subject it may
 *     add a check to a person's claim — the person's acceptance criterion
 *     is what the agent's instrument should test, there is no seeded line
 *     to silence, and the person's own external check stays beside it as a
 *     separate stream; edit / retire / detach stay scoped;
 *   - a claim about a CONCEPT is written through a door that keeps the
 *     Concept tree, never in passing: the DOOR decides, not the author
 *     (`ClaimActor.concepts`). It says what the work of every run that
 *     opened the page must look like, so it is not for an agent to add on
 *     its way through a build. The regular doors — the builder chat's tools
 *     and the meta surface — add, attach, edit and retire nothing on one,
 *     claim or check; their runs are still checked against them, and they
 *     read the verdicts. A door that sets `concepts` may, whoever writes
 *     through it: a person's `/claims` routes today, and a workflow that
 *     tends the tree (an AI author, stamped `ai` like any other, so fixed
 *     point 2 holds for its checks);
 *   - FIXED POINT 2 — a check stamped `ai` may not reach a grader: nothing
 *     SEALED (`src/sealed.ts`: the sealed namespaces `eval/*`, `meta/*` plus
 *     `STRUT_SEALED`, a step def's `sealed: true`, a workflow's `sealed:
 *     true`) anywhere in the check CLOSURE — named, nested in a subflow
 *     child, or granted to an agent — and an unresolvable closure is
 *     refused. Enforced here at write; the verify pass enforces it again at
 *     run time, because a subflow child can be republished afterwards.
 *
 * Every method returns a plain result (`{ ok: true, … }` or `{ error }`) —
 * the shape the tool layer hands to a model.
 */
import yaml from "js-yaml";
import { closureIncludes, flowClosure } from "./closure.js";
import { sealedCaller, sealedInClosure, sealedStepPatterns } from "./sealed.js";
import { validateWorkflowYaml } from "./validate.js";
import { workflowOf, type StepContext, type StepRegistry } from "./core.js";
import type { GraphBackend } from "./graph/backend.js";
import {
  CLAIM_EDGES,
  CLAIM_TYPE,
  ClaimsReader,
  EVIDENCE_TYPE,
  isExternalCheck,
  nodeOfSubject,
  subjectName,
  subjectOf,
  type CheckPolicy,
  type CheckRow,
  type ClaimCount,
  type ClaimRow,
  type ClaimStatus,
  type ClaimsReaderDeps,
  type ConceptVersionScope,
  type EvidenceRow,
  type RunEvidenceRow,
  type RunWhen,
  type SubjectRef,
} from "./graph/claims.js";
import { ClaimsError, ClaimsWriter, boundedName, type CheckData } from "./graph/claims-writer.js";
import { ensureJobNode } from "./graph/projector.js";
import { claimsBlockOf, type Upstream, type WorkspaceStore } from "./workspace.js";
import { PAGE_CALL as RUN_STEP_FLOW } from "./graph/scope.js";
import { latestRefs, withoutSealed, type EvidenceLocator } from "./ledger.js";
import { bootEnv } from "./env.js";
import type { NodeClaimsCapability } from "./capabilities.js";
import type { Verifier } from "./verify.js";
import { assertNodeTypeInFence } from "./packages/fence.js";

// ── Inputs (the tool-facing shapes) ─────────────────────────────────────────

/** A subject as a tool names it. */
export interface SubjectInput {
  kind: SubjectRef["kind"];
  /** Workflow name, custom step type, job id, or Concept name. */
  name: string;
}

/**
 * One check. A STEP check names a registry step (`type` + `config`); the
 * subject is that step's run input, so config templates read
 * `{{ input.output.* }}` / `{{ input.input.* }}`. An EXTERNAL check has no
 * `type` — only a `description` of what to look at and why code cannot.
 */
export interface CheckSpecInput {
  type?: string;
  config?: Record<string, unknown>;
  name?: string;
  description?: string;
  when?: RunWhen;
  policy?: CheckPolicy;
  freshnessDays?: number;
  sampleRate?: number;
}

export interface ClaimSpecInput {
  text: string;
  checks: CheckSpecInput[];
  sealed?: boolean;
}

/** Who is writing, and through which door. `scoped` = the meta surface:
 *  only what it stamped. `concepts` = a door that may write claims about
 *  Concepts, and their checks: one that keeps the Concept tree (a person's
 *  `/claims` routes; a workflow that tends the tree), never the doors of
 *  ordinary work (the builder chat's tools, the meta surface). */
export interface ClaimActor {
  publisher: string;
  scoped: boolean;
  concepts?: boolean;
  /** Its checks are held as the AI's are (fixed point 2: a closure that
   *  resolves and reaches no sealed step), whatever its stamp: a door whose
   *  checks a model may have chosen (`node/add-claim` from anyone but a
   *  sealed caller, src/sealed.ts `sealedCaller`). */
  checksAsAi?: boolean;
}

export type ClaimsResult<T> = ({ ok: true } & T) | { error: string };

export interface ClaimsAuthoringDeps extends ClaimsReaderDeps {
  graph: GraphBackend;
  workspace: WorkspaceStore;
  /** FRESH registry — a check may name a step published this turn. */
  getRegistry(): Promise<StepRegistry>;
  env?: Record<string, string | undefined>;
}

/** The stamp fixed point 2 keys on (`authoring.ts` `AI_PUBLISHER`). */
const AI_STAMP = "ai";
/** The speaker of a claim declared in a workflow's `claims:` block when the
 *  workflow carries no `publisher` to attribute it to. */
export const YAML_STAMP = "yaml";
const RUN_WHENS: readonly RunWhen[] = ["run", "publish"];
const POLICIES: readonly CheckPolicy[] = ["always", "on_change", "sample", "manual"];
const PAID_STEP_TYPES = ["agent", "llm"];

export function toSubjectRef(s: SubjectInput): SubjectRef {
  return subjectOf(s.kind, s.name);
}

/** What a check's subjects make of it (the write-time rules below). */
interface CheckOn {
  job?: boolean;
  concept?: boolean;
  node?: boolean;
}
const onOf = (subjects: readonly SubjectRef[]): CheckOn => ({
  job: subjects.some((s) => s.kind === "job"),
  concept: subjects.some((s) => s.kind === "concept"),
  node: subjects.some((s) => s.kind === "node"),
});

/**
 * One contract from a workflow's `claims:` block and a publish call's
 * `claims` arg: the block first, then arg entries whose text it does not
 * already carry (exact, trimmed). Undefined when both are empty, so the
 * callers' "no contract" paths stay as they were.
 */
export function mergeClaimSpecs(
  block: readonly ClaimSpecInput[] | undefined,
  arg: readonly ClaimSpecInput[] | undefined,
): ClaimSpecInput[] | undefined {
  const out: ClaimSpecInput[] = [];
  const seen = new Set<string>();
  for (const c of [...(block ?? []), ...(arg ?? [])]) {
    const text = typeof c?.text === "string" ? c.text.trim() : "";
    if (text && seen.has(text)) continue;
    if (text) seen.add(text);
    out.push(c);
  }
  return out.length > 0 ? out : undefined;
}

/** What `reconcileWorkflowClaims` did for one workflow (and
 *  `reconcileAppClaims` for one app: `retired` too; `applyPackageClaims`
 *  for one step or workflow: `checks` too, what it did to the checks of
 *  the claims that were there, when it did anything). */
export interface ClaimsReconcileOutcome {
  name: string;
  added: number;
  existing: number;
  retired?: number;
  checks?: { added: number; edited: number; retired: number };
  error?: string;
}

/** What makes one check another: an edit that changes none of these is no edit. */
const CHECK_FIELDS = ["name", "description", "step_type", "step_config", "run_when", "policy", "freshness_days", "sample_rate"] as const;
type CheckFields = { [F in (typeof CHECK_FIELDS)[number]]?: unknown };
const sameCheck = (a: CheckFields, b: CheckFields): boolean => CHECK_FIELDS.every((f) => (a[f] ?? undefined) === (b[f] ?? undefined));

/** The same instrument: the same step and config, or an external check's description. */
const sameInstrument = (w: CheckData, k: CheckRow): boolean =>
  (w.step_type ?? undefined) === (k.step_type ?? undefined) && (w.step_type ? w.step_config === (k.step_config ?? undefined) : w.description === (k.description ?? undefined));

/** Which check a claim has is the one a package's file now describes, tried
 *  in turn: the same check; the same name and instrument, whatever its
 *  policy; the same instrument; the same name. `applyPackageClaims` then
 *  takes the package's own checks left over, in the order the claim lists
 *  them. */
const CHECK_MATCHES: ReadonlyArray<(want: CheckData, have: CheckRow) => boolean> = [
  sameCheck,
  (w, k) => w.name === k.name && sameInstrument(w, k),
  sameInstrument,
  (w, k) => w.name === k.name,
];

/** The step that plays a journey: an app claim's one check (plans/journey-claims.md). */
export const JOURNEY_CHECK_STEP = "app/journey";

/** One journey of an app (or of a node a package keeps), as its claim is
 *  recorded from it. */
export interface AppJourneyClaim {
  /** The file's name, `journeys/<journey>.yaml`. */
  journey: string;
  /** Its `claim:` line. */
  claim: string;
}

/** The journey an app claim's check plays (its config's `journey`), or a
 *  node claim's journey check (its name); undefined for a check that plays
 *  none. */
export function journeyOfCheck(check: Pick<CheckRow, "step_type" | "step_config" | "name" | "description">): string | undefined {
  // A node's journey check is external, named by its journey and described
  // as `nodeJourneyCheckSpec` writes it. Any other external check on a node
  // (`node/add-claim`, `POST /claims`) is not a journey's.
  if (!check.step_type) return check.name && check.description === nodeJourneyCheckSpec(check.name).description ? check.name : undefined;
  if (check.step_type !== JOURNEY_CHECK_STEP || !check.step_config) return undefined;
  try {
    const journey = (JSON.parse(check.step_config) as Record<string, unknown>)["journey"];
    return typeof journey === "string" ? journey : undefined;
  } catch {
    return undefined;
  }
}

/** The check that plays one journey of `app` on the version under check:
 *  what `verifyApp` hands it is `{ app, version, hash, mode }`. `manual`:
 *  journeys are played when someone asks (plans/app-journeys.md, ruled). */
export function journeyCheckSpec(app: string, journey: string): CheckSpecInput {
  return {
    name: journey,
    type: JOURNEY_CHECK_STEP,
    config: { app, journey, version: "{{ input.version }}", mode: "{{ input.mode }}" },
    policy: "manual",
  };
}

/** The check of one journey of a NODE a package keeps
 *  (plans/workspace-journey-claims.md): external, since no step here plays
 *  one journey of it alone — the package plays them all where the node's
 *  app runs, and strut records each play (`journeys.web` with `node`).
 *  Named by the journey's file; `manual`, as an app's. */
export function nodeJourneyCheckSpec(journey: string): CheckSpecInput {
  return {
    name: journey,
    description: `The journey ${journey}, played with the others where the app runs. Each play is recorded as it ends; strut cannot play one alone.`,
    policy: "manual",
  };
}

const fail = (e: unknown): { error: string } => {
  if (e instanceof ClaimsError) return { error: e.message };
  return { error: e instanceof Error ? e.message : String(e) };
};

export interface ClaimListing {
  id: string;
  text: string;
  speaker?: string;
  /** True when the Claim lives in `SEALED_CLAIMS_NAMESPACE` (`"sealed"`). */
  sealed?: true;
  status: ClaimStatus["status"];
  /** Current-version verdict count and one-sided 95% Clopper–Pearson lower bound. */
  count: ClaimCount;
  assertedOnly: boolean;
  unverified: number;
  openSlot: boolean;
  /** The newest evidence carrying the verdict. `about` is the version it
   *  observed; `locator` where to look (a job file's url, a file). */
  latest?: {
    content?: string;
    observedAt?: number;
    mode?: string;
    check?: string;
    checkVersion?: string;
    by?: string;
    run?: { name?: string; runId?: string; path?: string };
    about?: string;
    locator?: EvidenceLocator;
  };
  /** Open questions an external check is waiting on — the panel's to-dos. */
  slots: Array<{ evidence: string; check?: string; question?: string; run?: { name?: string; runId?: string; path?: string } }>;
  checks: Array<{
    id: string;
    name: string;
    external: boolean;
    type?: string;
    config?: unknown;
    description?: string;
    when?: string;
    policy?: string;
    freshnessDays?: number;
    sampleRate?: number;
    publisher?: string;
  }>;
}

/** One piece of evidence about one run (`GET /workflows/:name/evidence`) —
 *  `latest`'s shape, plus the claim it answers and what it was about. */
export interface RunEvidence {
  claim: { id: string; text: string };
  /** The subject and exact version the check observed: the workflow, a
   *  step it executed, the job it was a turn of (version = the run), or a
   *  Concept whose page it opened. */
  subject?: { kind: SubjectRef["kind"]; name: string; version: string };
  /** `open` = an external check's question, still waiting on someone. */
  verdict: "supports" | "refutes" | "open";
  content?: string;
  /** An open slot's question. */
  question?: string;
  observedAt?: number;
  mode?: string;
  check?: string;
  checkVersion?: string;
  by?: string;
  run: { name?: string; runId?: string; path?: string };
}

export type ClaimsAuthoring = ReturnType<typeof buildClaimsAuthoring>;

export function buildClaimsAuthoring(deps: ClaimsAuthoringDeps) {
  const reader = new ClaimsReader(deps.graph, { jobs: deps.jobs, ...(deps.branches ? { branches: deps.branches } : {}) });
  const writer = new ClaimsWriter(deps.graph, reader);
  const sealedPatterns = () => sealedStepPatterns(deps.env ?? bootEnv());

  /** Is the job on file? (A record with a run: `recordRun` writes it at
   *  `run.start`.) Without an index no job is. */
  const jobOnFile = async (id: string) => !!(await deps.jobs?.runs?.(id));

  /** Register `Claim —ABOUT→ <Type>` and `Evidence —ABOUT→ <Type>` edge rules
   *  on first write for a package-owned node type (matching `reconcileNodeClaims`). */
  async function ensureNodeAboutSchemas(type: string): Promise<void> {
    for (const source of [CLAIM_TYPE, EVIDENCE_TYPE]) {
      if (!(await deps.graph.schemas.edgeSchema(CLAIM_EDGES.ABOUT, source, type))) {
        await deps.graph.schemas.createEdgeSchema(source, CLAIM_EDGES.ABOUT, type);
      }
    }
  }

  /** A job subject's node must exist before the writer attaches anything to
   *  it: upsert it from the record (plans/job-claims.md §1). A package node
   *  subject's type gets its two ABOUT edge schemas registered on first write. */
  async function ensureSubjectNodes(subjects: readonly SubjectRef[]): Promise<void> {
    for (const s of subjects) {
      if (s.kind === "job") {
        if (!(await ensureJobNode(deps.graph, deps.jobs, s.id))) {
          throw new ClaimsError("NOT_FOUND", `job "${s.id}" is not on file — a job exists once a run was launched under it (POST …/run { job })`);
        }
      } else if (s.kind === "node") {
        const at = nodeOfSubject(s.name);
        if (!at) throw new ClaimsError("INVALID", `a node is named <Type>/<name> of a package's type, not "${s.name}"`);
        if (!(await deps.graph.schemas.schema(at.type))) {
          throw new ClaimsError("NOT_FOUND", `node type "${at.type}" is not in the graph`);
        }
        await ensureNodeAboutSchemas(at.type);
      }
    }
  }

  /**
   * Record a subject's journeys as its claims, EXACTLY: one claim per
   * journey, its text the journey's `claim:` line, its one check `specOf`
   * the journey. A claim about the subject that no journey carries any more
   * — its file gone, its `claim:` or its name changed — is retired (its
   * evidence stays with it), and the journey's is recorded new. Only a
   * journey's own claims (a check that plays one, `journeyOfCheck`) are
   * this reconcile's: a claim another door wrote about a node
   * (`node/add-claim`, `POST /claims`, an attach) is left as it is. The
   * speaker is the `publisher`, else `yaml`. An outcome, never a throw; the
   * registry is built (`ctx`, shared across subjects) only when one has
   * something to record.
   */
  async function reconcileJourneys(
    ref: SubjectRef,
    journeys: readonly AppJourneyClaim[],
    publisher: string | undefined,
    specOf: (journey: string) => CheckSpecInput,
    ctx: { normalize?: NormalizeCtx },
  ): Promise<ClaimsReconcileOutcome> {
    const name = subjectName(ref);
    try {
      const keyOf = (journey: string, text: string) => `${journey}\n${text.trim()}`;
      const want = new Map(journeys.filter((j) => j.claim.trim()).map((j) => [keyOf(j.journey, j.claim), j]));
      let existing = 0;
      let retired = 0;
      const speaker = publisher || YAML_STAMP;
      for (const claim of await reader.claimsFor(ref)) {
        // What a node's keeper said of it (`node/set-claims`, `node/add-claim`)
        // is another speaker's, whatever its checks are named: not a journey's.
        if (ref.kind === "node" && claim.speaker_name !== speaker) continue;
        const named = (await reader.checksFor(claim.id)).map(journeyOfCheck).filter((j): j is string => !!j);
        if (named.length === 0) continue;
        const key = named.length === 1 ? keyOf(named[0]!, claim.claim_text) : undefined;
        if (key && want.has(key)) {
          want.delete(key);
          existing++;
        } else {
          await writer.retireClaim(claim.id);
          retired++;
        }
      }
      let added = 0;
      if (want.size) {
        if (!(await reader.subjectRefId(ref))) throw new ClaimsError("NOT_FOUND", `${ref.kind} "${name}" is not in the graph`);
        ctx.normalize ??= await normalizeCtx();
        const actor: ClaimActor = { publisher: speaker, scoped: false };
        const specs = [...want.values()].map((j) => ({ text: j.claim.trim(), checks: [specOf(j.journey)] }));
        for (const c of await normalizeClaims(specs, actor, ctx.normalize)) {
          await writer.addClaim({ subjects: [ref], text: c.text, speaker: actor.publisher, checks: c.checks });
          added++;
        }
      }
      return { name, added, existing, retired };
    } catch (e) {
      return { name, added: 0, existing: 0, error: fail(e).error };
    }
  }

  /** Whether an actor may author or mutate sealed Claims (`SEALED_CLAIMS_NAMESPACE`). */
  const canTouchSealed = (actor: ClaimActor) => !actor.scoped && actor.publisher !== AI_STAMP;

  /** The subjects a claim is about — what decides a check's defaults. */
  const subjectsOfClaim = async (claimId: string, includeSealed = false): Promise<SubjectRef[]> =>
    (await reader.subjectsOf(claimId, { includeSealed })).map((s) => s.subject);

  /** What validating a check needs from the deployment, resolved ONCE per
   *  call (a registry rebuild re-materializes every custom step, so it is
   *  never done per check): the FRESH registry and the workflow list. */
  interface NormalizeCtx {
    registry: StepRegistry;
    workflows: Array<{ name: string; versions: string[] }>;
  }
  async function normalizeCtx(): Promise<NormalizeCtx> {
    const registry = await deps.getRegistry();
    const workflows = await deps.workspace.listWorkflows().catch(() => []);
    return { registry, workflows: workflows.map((w) => ({ name: w.name, versions: w.versions })) };
  }

  /** Validate one spec and apply the write-time defaults. `on.job` = the
   *  check is on a job subject (plans/job-claims.md §5): `manual` by
   *  default whatever the step, `sample` refused. `on.concept` = on a
   *  Concept: never at publish. Throws ClaimsError. */
  async function normalizeCheck(spec: CheckSpecInput, actor: ClaimActor, where: string, ctx: NormalizeCtx, on: CheckOn = {}): Promise<CheckData> {
    const job = !!on.job;
    if (!spec || typeof spec !== "object") throw new ClaimsError("INVALID", `${where}: a check is an object — { type, config } for a step check, { description } for an external one`);
    const when = spec.when ?? "run";
    if (!RUN_WHENS.includes(when)) throw new ClaimsError("INVALID", `${where}: when must be one of ${RUN_WHENS.join(" | ")}`);
    if (spec.policy !== undefined && !POLICIES.includes(spec.policy)) throw new ClaimsError("INVALID", `${where}: policy must be one of ${POLICIES.join(" | ")}`);
    if (job && spec.policy === "sample") {
      throw new ClaimsError("INVALID", `${where}: policy "sample" has no meaning on a job — a job has turns, not a stream of runs. Use manual (the default: fires on meta/verify-job or a person's Verify), on_change (once per turn) or always`);
    }
    if (job && when === "publish") throw new ClaimsError("INVALID", `${where}: a job is never published — a check on a job runs when the job is verified (when: run)`);
    if (on.concept && when === "publish") throw new ClaimsError("INVALID", `${where}: a Concept is never published — a check on a Concept runs when a run that opened its page is verified (when: run)`);
    if (on.node && when === "publish") throw new ClaimsError("INVALID", `${where}: a node is never published — a check on a node runs when the node is verified (when: run)`);
    if (spec.freshnessDays !== undefined && !(Number.isInteger(spec.freshnessDays) && spec.freshnessDays > 0)) {
      throw new ClaimsError("INVALID", `${where}: freshnessDays must be a positive integer`);
    }
    if (spec.sampleRate !== undefined && !(typeof spec.sampleRate === "number" && spec.sampleRate > 0 && spec.sampleRate <= 1)) {
      throw new ClaimsError("INVALID", `${where}: sampleRate must be in (0, 1]`);
    }
    if (spec.policy === "sample" && spec.sampleRate === undefined) throw new ClaimsError("INVALID", `${where}: policy "sample" needs a sampleRate`);
    const common = {
      run_when: when,
      ...(spec.freshnessDays !== undefined ? { freshness_days: spec.freshnessDays } : {}),
      ...(spec.sampleRate !== undefined ? { sample_rate: spec.sampleRate } : {}),
      publisher: actor.publisher,
    };

    // External: answered by a person or an outside system through a slot.
    if (!spec.type) {
      const description = spec.description?.trim();
      if (!description) {
        throw new ClaimsError("INVALID", `${where}: give a step check a \`type\` (+ config), or an external check a \`description\` saying what to look at and why code cannot check it`);
      }
      if (spec.config !== undefined) throw new ClaimsError("INVALID", `${where}: \`config\` without a \`type\` — name the step that runs it`);
      if (when === "publish") throw new ClaimsError("INVALID", `${where}: an external check cannot run at publish (there is no run to look at)`);
      return { ...common, name: spec.name?.trim() || boundedName(description).slice(0, 60), description, policy: spec.policy ?? (job ? "manual" : "on_change") };
    }

    const { registry } = ctx;
    if (!registry[spec.type]) throw new ClaimsError("INVALID", `${where}: step type "${spec.type}" not found — a check names a registry step (exec, llm, agent, subflow, or a custom step)`);
    const config = spec.config ?? {};
    if (typeof config !== "object" || Array.isArray(config)) throw new ClaimsError("INVALID", `${where}: config must be an object`);
    let step_config: string;
    try {
      step_config = JSON.stringify(config);
    } catch {
      throw new ClaimsError("INVALID", `${where}: config is not JSON-serializable`);
    }

    const closure = await flowClosure({ steps: [{ id: "check", type: spec.type, config }] }, deps.workspace);
    if (actor.publisher === AI_STAMP || actor.checksAsAi) {
      if (!closure.resolvable) {
        throw new ClaimsError("REFUSED", `${where}: this check's closure cannot be resolved (a subflow with a templated or missing \`workflow\`/\`version\`, or templated agentTools) — a check must name exactly what it runs`);
      }
      const grader = sealedInClosure(closure, registry, sealedPatterns());
      if (grader) {
        throw new ClaimsError("REFUSED", `${where}: a check may not reach a sealed ${grader} — a contract the producer can see must never embed its grader`);
      }
    }
    // The same static check a workflow gets — a check IS a one-step flow whose
    // input is the subject, so `{{ input.* }}` is the only root it can read.
    // Catching a mistyped config here beats a check that silently never runs.
    const v = validateWorkflowYaml(yaml.dump({ name: "check", steps: [{ id: "check", type: spec.type, config }] }), {
      registry,
      workflows: ctx.workflows,
      name: "check",
    });
    if (!v.ok) {
      const list = v.errors.map((e) => `${e.path.replace(/^steps\[0\]\.?/, "") || "check"}: ${e.message}`).join("; ");
      throw new ClaimsError("INVALID", `${where}: the check's config is not valid for step "${spec.type}" — ${list}. (get_step("${spec.type}") shows its config.)`);
    }

    const presumedPaid = !closure.resolvable || PAID_STEP_TYPES.some((t) => closureIncludes(closure, t));
    return {
      ...common,
      name: spec.name?.trim() || spec.type,
      ...(spec.description?.trim() ? { description: spec.description.trim() } : {}),
      step_type: spec.type,
      step_config,
      policy: spec.policy ?? (job ? "manual" : presumedPaid ? "on_change" : "always"),
    };
  }

  async function normalizeClaims(
    claims: readonly ClaimSpecInput[],
    actor: ClaimActor,
    ctx?: NormalizeCtx,
    on: CheckOn = {},
  ): Promise<Array<{ text: string; checks: CheckData[]; sealed: boolean }>> {
    const out: Array<{ text: string; checks: CheckData[]; sealed: boolean }> = [];
    const seen = new Set<string>();
    const resolved = ctx ?? (claims.length > 0 ? await normalizeCtx() : undefined);
    for (const [i, c] of claims.entries()) {
      const text = typeof c?.text === "string" ? c.text.trim() : "";
      if (!text) throw new ClaimsError("INVALID", `claims[${i}]: text is empty`);
      if (seen.has(text)) throw new ClaimsError("INVALID", `claims[${i}]: the same text appears twice`);
      seen.add(text);
      const sealed = c.sealed === true;
      if (sealed && actor.publisher === AI_STAMP) {
        throw new ClaimsError("REFUSED", `claims[${i}]: sealed claims cannot be authored by an AI publisher`);
      }
      if (!Array.isArray(c.checks) || c.checks.length === 0) {
        throw new ClaimsError("INVALID", `claims[${i}] ("${boundedName(text).slice(0, 60)}"): every claim needs at least one check — if code cannot check it, give it an external check ({ description })`);
      }
      const checks: CheckData[] = [];
      for (const [j, k] of c.checks.entries()) checks.push(await normalizeCheck(k, actor, `claims[${i}].checks[${j}]`, resolved!, on));
      out.push({ text, checks, sealed });
    }
    return out;
  }

  /**
   * Door one, part 2 — after the publish. The arg only ever ADDS: a claim
   * whose text exactly matches an ACTIVE claim already about the subject
   * is skipped (a republish with the same arg is a no-op); it never edits,
   * retires or detaches. `count` is the subject's active claims afterwards;
   * zero is a fine answer (a step that only reads or reshapes data needs none).
   */
  /** A claims block may seal a claim only in a sealed workflow of this
   *  server's own (`sealed: true`, which the meta surface never reads): any
   *  other file — an ordinary workflow's YAML, a package's — is read by the
   *  AI, so the text it holds is no secret. */
  async function requireSealedHome(ref: SubjectRef): Promise<void> {
    const refused = new ClaimsError("REFUSED", "a sealed claim (an eval's) is written only in a sealed workflow's own `claims:` block (`sealed: true`), from strut's admin page, or by a sealed workflow's run — any other file is read by the AI");
    if (ref.kind !== "workflow") throw refused;
    const [flow, meta] = await Promise.all([deps.workspace.getWorkflow(ref.name).catch(() => null), deps.workspace.getWorkflowMetadata(ref.name).catch(() => null)]);
    if (flow?.sealed !== true || meta?.versions?.[meta.active]?.upstream) throw refused;
  }

  async function applyClaimsArg(
    subject: SubjectInput,
    claims: readonly ClaimSpecInput[] | undefined,
    actor: ClaimActor,
    ctx?: NormalizeCtx,
  ): Promise<{ count: number; added: number; existing: number; error?: string }> {
    const ref = toSubjectRef(subject);
    let added = 0;
    let existing = 0;
    let error: string | undefined;
    const includeSealed = canTouchSealed(actor);
    try {
      if (claims?.some((c) => c.sealed)) await requireSealedHome(ref);
      const have = new Set((await reader.claimsFor(ref, { includeSealed })).map((c) => c.claim_text));
      for (const c of await normalizeClaims(claims ?? [], actor, ctx, onOf([ref]))) {
        if (have.has(c.text)) {
          existing++;
          continue;
        }
        await writer.addClaim({ subjects: [ref], text: c.text, speaker: actor.publisher, checks: c.checks, ...(c.sealed ? { sealed: true } : {}) });
        added++;
      }
    } catch (e) {
      error = fail(e).error;
    }
    const count = (await reader.claimsFor(ref, { includeSealed }).catch(() => [])).length;
    return {
      count,
      added,
      existing,
      ...(error ? { error: `published, but writing claims failed: ${error}` } : {}),
    };
  }

  /**
   * A package's claims about its steps and workflows (a step's
   * `<name>.claims.yaml`, a workflow's `claims:` block), as the release has
   * them, applied at every install and update of the package, whether or not
   * the item's code changed: a release that changes only a check reaches
   * every box that follows the package. Matched by text, as `applyClaimsArg`
   * matches: a claim the file adds is written, spoken by the package.
   *
   * A claim of that text the PACKAGE spoke has its checks matched to the
   * file's (`CHECK_MATCHES`, against every active check on it): a match the
   * package wrote and the file changed is edited in place, a successor as
   * `editCheck` writes; a match someone else wrote is left as it is (a
   * person who edited the package's check owns the successor, and keeps
   * their edit); a check the file names that matches none is added, or takes
   * the place of one of the package's own left over, in the order the claim
   * lists them; a check the package wrote that the file no longer names is
   * retired (its evidence stays with it). A claim the package spoke that
   * the file no longer carries (dropped, reworded, or the file gone: an entry
   * with no claims) is retired, unless someone attached it to another
   * subject too. Nothing anyone else wrote is touched: a claim of the same
   * text a person or `ai` spoke stays as it is. The file is the truth, as a
   * workflow's block is at boot: a claim of the package's that someone
   * retired or reworded is written again.
   *
   * An outcome per subject, in order, never a throw. The registry is built
   * once, and only when there is a claim to read.
   */
  async function applyPackageClaims(
    entries: ReadonlyArray<{ subject: SubjectInput; claims: readonly ClaimSpecInput[] }>,
    publisher: string,
    // SAID OF A NODE (`setNodeClaims`, `opts.said`): the list is the
    // speaker's word on a node it keeps, said for a person. Every check on a
    // claim the speaker spoke is the list's to edit and retire, whoever it
    // was written for; a check written or changed now is stamped with that
    // person (`checksBy`), whom its runs are billed to (src/verify.ts
    // `judgeNode`); a check the list leaves as it was keeps the stamp it had.
    opts: { said?: boolean; checksBy?: string; checksAsAi?: boolean } = {},
  ): Promise<ClaimsReconcileOutcome[]> {
    const out: ClaimsReconcileOutcome[] = [];
    const actor: ClaimActor = { publisher: opts.checksBy ?? publisher, scoped: false, ...(opts.checksAsAi ? { checksAsAi: true } : {}) };
    const mine = (k: CheckRow) => !!opts.said || k.publisher === publisher;
    let ctx: NormalizeCtx | undefined;
    for (const { subject, claims } of entries) {
      const ref = toSubjectRef(subject);
      let added = 0;
      let existing = 0;
      let retired = 0;
      const checks = { added: 0, edited: 0, retired: 0 };
      const outcome = () => ({
        name: subjectName(ref),
        added,
        existing,
        ...(retired ? { retired } : {}),
        ...(checks.added || checks.edited || checks.retired ? { checks: { ...checks } } : {}),
      });
      // A package's files are public: an eval's sealed claim is never shipped
      // in one (a sealed workflow writes it at run time), so none is written,
      // and none is matched or retired here.
      const shipped = claims.filter((c) => !c.sealed);
      const unsealed = claims.length - shipped.length;
      try {
        if (shipped.length) ctx ??= await normalizeCtx();
        const have = await reader.claimsFor(ref);
        const want = await normalizeClaims(shipped, actor, ctx);
        for (const c of want) {
          const same = have.filter((h) => h.claim_text === c.text);
          if (!same.length) {
            await writer.addClaim({ subjects: [ref], text: c.text, speaker: publisher, checks: c.checks });
            added++;
            continue;
          }
          existing++;
          const own = same.find((h) => h.speaker_name === publisher);
          if (!own) continue;
          // The package's own first: where one of its checks and someone else's match alike, it is the package's.
          const pool = (await reader.checksFor(own.id)).sort((a, b) => Number(mine(b)) - Number(mine(a)));
          const pairs: Array<[CheckData, CheckRow]> = [];
          let left = c.checks;
          const take = (match: (w: CheckData, k: CheckRow) => boolean) => {
            left = left.filter((w) => {
              const i = pool.findIndex((k) => match(w, k));
              if (i < 0) return true;
              pairs.push([w, pool.splice(i, 1)[0]!]);
              return false;
            });
          };
          for (const match of CHECK_MATCHES) take(match);
          take((_, k) => mine(k));
          for (const [w, k] of pairs) {
            if (!mine(k) || sameCheck(w, k)) continue;
            await writer.editCheck(k.id, w);
            checks.edited++;
          }
          for (const w of left) {
            await writer.addCheck(own.id, w);
            checks.added++;
          }
          // What the package wrote that the file no longer names: retired, after the
          // file's are in, so the claim is never left without a check.
          for (const k of pool) {
            if (!mine(k)) continue;
            await writer.retireCheck(k.id);
            checks.retired++;
          }
        }
        // What the package said that the file no longer does: retired. Not one
        // someone attached to another subject too: that use of it is theirs.
        const texts = new Set(want.map((c) => c.text));
        for (const h of have) {
          if (h.speaker_name !== publisher || texts.has(h.claim_text)) continue;
          if ((await reader.subjectsOf(h.id)).length > 1) continue;
          await writer.retireClaim(h.id);
          retired++;
        }
        out.push(unsealed ? { ...outcome(), error: `${unsealed} sealed claim(s) not written: a package's files are public, so a sealed (eval) claim is written at run time by a sealed workflow` } : outcome());
      } catch (e) {
        out.push({ ...outcome(), error: fail(e).error });
      }
    }
    return out;
  }

  /** Did `actor` publish this subject? (The meta surface's ownership rule.)
   *  A job is nobody's template: the agent working it states what it must
   *  deliver, so a job subject is always its author's to claim about. */
  async function ownsSubject(subject: SubjectRef, actor: ClaimActor): Promise<boolean> {
    if (subject.kind === "job") return true;
    // Nobody published a Concept: the meta surface owns none (and its door
    // is refused before this).
    if (subject.kind === "concept") return false;
    // An app's claims are its journeys, and so are a package node's: no door
    // writes one (reconcileAppClaims, reconcileNodeClaims).
    if (subject.kind === "app" || subject.kind === "node") return false;
    if (subject.kind === "step") return (await deps.workspace.listSteps({ publisher: actor.publisher })).some((s) => s.type === subject.type);
    return (await deps.workspace.getWorkflowMetadata(subject.name))?.publisher === actor.publisher;
  }

  async function requireOwnedSubjects(subjects: readonly SubjectRef[], actor: ClaimActor, verb: string): Promise<void> {
    if (!actor.scoped) return;
    for (const s of subjects) {
      if (!(await ownsSubject(s, actor))) {
        throw new ClaimsError("REFUSED", `${s.kind} "${subjectName(s)}" was not published by "${actor.publisher}" — the meta surface only ${verb} subjects it authored`);
      }
    }
  }

  /** A claim about a Concept is written through a door that keeps the
   *  Concept tree (`ClaimActor.concepts`): the door decides, not the author.
   *  `subjects` = what the write touches. */
  function requireConceptDoor(subjects: readonly SubjectRef[], actor: ClaimActor): void {
    const concept = actor.concepts ? undefined : subjects.find((s) => s.kind === "concept");
    if (concept) {
      throw new ClaimsError("REFUSED", `concept "${subjectName(concept)}": claims about a Concept, and their checks, are not written from here — they are kept where the Concept tree is tended. Work done here is checked against them, and changes nothing on them`);
    }
  }
  /** The same, for a write on an existing claim (read only at a door without `concepts`). */
  async function requireConceptDoorFor(claimIds: readonly string[], actor: ClaimActor): Promise<void> {
    if (actor.concepts) return;
    const includeSealed = canTouchSealed(actor);
    for (const id of claimIds) requireConceptDoor(await subjectsOfClaim(id, includeSealed), actor);
  }

  /** For an actor who may not touch sealed claims (the AI, the meta
   *  surface): the claim, read as that actor sees it — a sealed one is not
   *  found. A person reads nothing here (null): they see every claim, and
   *  the writer finds a missing one. */
  async function requireVisibleClaim(id: string, actor: ClaimActor): Promise<ClaimRow | null> {
    if (canTouchSealed(actor)) return null;
    const claim = await reader.getClaim(id);
    if (!claim) throw new ClaimsError("NOT_FOUND", `claim "${id}" not found`);
    return claim;
  }

  function requireOwnedClaim(claim: { id: string; speaker_name?: string } | null, actor: ClaimActor, verb: string): void {
    if (claim && actor.scoped && claim.speaker_name !== actor.publisher) {
      throw new ClaimsError("REFUSED", `claim "${claim.id}" was written by "${claim.speaker_name ?? "someone else"}" — the meta surface only ${verb} claims it wrote. Add your own claim instead.`);
    }
  }

  /** Ensure `actor` can see/mutate `id`: AI / scoped actors never see sealed claims. */
  async function requireAccessibleClaim(id: string, actor: ClaimActor, verb: string): Promise<void> {
    const claim = await requireVisibleClaim(id, actor);
    requireOwnedClaim(claim, actor, verb);
  }

  async function requireVisibleCheck(id: string, actor: ClaimActor): Promise<CheckRow> {
    const includeSealed = canTouchSealed(actor);
    const check = await reader.getCheck(id, { includeSealed });
    if (!check) throw new ClaimsError("NOT_FOUND", `check "${id}" not found`);
    return check;
  }

  function requireOwnedCheck(check: CheckRow, actor: ClaimActor, verb: string): void {
    if (actor.scoped && check.publisher !== actor.publisher) {
      throw new ClaimsError("REFUSED", `check "${check.id}" was written by "${check.publisher ?? "someone else"}" — the meta surface only ${verb} checks it wrote`);
    }
  }

  const runOf = (e: EvidenceRow) => ({
    ...(e.source?.run_key ? { name: e.source.run_key } : {}),
    ...(e.source?.run_id ? { runId: e.source.run_id } : {}),
    ...(e.source?.context?.path ? { path: e.source.context.path } : {}),
  });

  const listingOf = (k: CheckRow): ClaimListing["checks"][number] => {
    let config: unknown;
    if (k.step_config) {
      try {
        config = JSON.parse(k.step_config);
      } catch {
        config = k.step_config;
      }
    }
    return {
      id: k.id,
      name: k.name,
      external: isExternalCheck(k),
      ...(k.step_type ? { type: k.step_type } : {}),
      ...(config !== undefined ? { config } : {}),
      ...(k.description ? { description: k.description } : {}),
      ...(k.run_when ? { when: k.run_when } : {}),
      ...(k.policy ? { policy: k.policy } : {}),
      ...(k.freshness_days !== undefined ? { freshnessDays: k.freshness_days } : {}),
      ...(k.sample_rate !== undefined ? { sampleRate: k.sample_rate } : {}),
      ...(k.publisher ? { publisher: k.publisher } : {}),
    };
  };

  return {
    reader,
    writer,

    /**
     * The `claims:` blocks of the workflows already in the workspace, applied
     * (plans/claims.md §2, door one) — for the publish paths that never pass
     * through a door: a boot seeder writing templates straight into the
     * store, a script, an older strut. Reads each workflow's ACTIVE source;
     * a block is the same contract as the publish arg, so this is
     * `applyClaimsArg` per workflow — additive and idempotent, a re-run is a
     * no-op. The speaker is the workflow's `publisher` (a seeder's stamp,
     * `ai` for a builder-authored one), else `yaml`; never scoped. A block
     * this deployment cannot honor (a check naming a step it lacks) is an
     * outcome with `error`, never a throw — one broken template must not
     * stop the rest. Safe to run at every boot.
     */
    async reconcileWorkflowClaims(names?: readonly string[]): Promise<ClaimsReconcileOutcome[]> {
      const out: ClaimsReconcileOutcome[] = [];
      const entries = await deps.workspace.listWorkflows();
      let ctx: NormalizeCtx | undefined;
      for (const w of entries) {
        if (names && !names.includes(w.name)) continue;
        try {
          const block = claimsBlockOf(await deps.workspace.getWorkflowSource(w.name, w.activeVersion));
          if (!block) continue;
          ctx ??= await normalizeCtx();
          const actor: ClaimActor = { publisher: w.publisher || YAML_STAMP, scoped: false };
          const r = await applyClaimsArg({ kind: "workflow", name: w.name }, block, actor, ctx);
          out.push({ name: w.name, added: r.added, existing: r.existing, ...(r.error ? { error: r.error } : {}) });
        } catch (e) {
          out.push({ name: w.name, added: 0, existing: 0, error: fail(e).error });
        }
      }
      return out;
    },

    /**
     * An APP's claims are its JOURNEYS (plans/journey-claims.md): one claim
     * per file of its active version's `journeys/`, the file's `claim:` its
     * text, its one check `app/journey` playing that file (`journeyCheckSpec`).
     * EXACT where a workflow's block is additive: a claim about the app that
     * no journey carries any more — its file gone, its `claim:` or its name
     * changed — is retired (its evidence stays with it), and the journey's is
     * recorded new. No door writes a claim about an app, so every one is a
     * journey's. The speaker is the app's `publisher`, else `yaml`. Each app
     * is an outcome, never a throw; the registry is built only when one has
     * something to record. Safe to run at every boot, publish and play.
     */
    async reconcileAppClaims(apps: ReadonlyArray<{ app: string; journeys: readonly AppJourneyClaim[]; publisher?: string }>): Promise<ClaimsReconcileOutcome[]> {
      const out: ClaimsReconcileOutcome[] = [];
      const ctx: { normalize?: NormalizeCtx } = {};
      for (const a of apps) out.push(await reconcileJourneys({ kind: "app", name: a.app }, a.journeys, a.publisher, (j) => journeyCheckSpec(a.app, j), ctx));
      return out;
    },

    /**
     * A NODE a package keeps (plans/workspace-journey-claims.md): its claims
     * are the journeys strut played against what the package runs — one
     * claim per journey (its `claim:` line), its one check external and named
     * by the file (`nodeJourneyCheckSpec`). Exact, as an app's. The node is
     * `<Type>/<name>`, the live node of that type with that `name`; its type
     * gets the two claim edge rules (`Claim —ABOUT→`, `Evidence —ABOUT→`) the
     * first time, so strut names no package's type. An outcome, never a throw.
     */
    async reconcileNodeClaims(node: string, journeys: readonly AppJourneyClaim[], publisher?: string): Promise<ClaimsReconcileOutcome> {
      const at = nodeOfSubject(node);
      if (!at) return { name: node, added: 0, existing: 0, error: `a node is named <Type>/<name> of a package's type, not "${node}"` };
      try {
        await ensureNodeAboutSchemas(at.type);
      } catch (e) {
        return { name: node, added: 0, existing: 0, error: fail(e).error };
      }
      return reconcileJourneys({ kind: "node", name: node }, journeys, publisher, nodeJourneyCheckSpec, {});
    },

    /**
     * What a node's keeper says must hold of it, EXACTLY (`node/set-claims`):
     * the list is the speaker's word on the node, so a claim it spoke that
     * the list no longer carries is retired, a check is edited in place, and
     * nothing another speaker wrote (a journey's claim, a person's) is
     * touched (`applyPackageClaims`, `said`). Each check fires when its
     * keeper asks (`manual`: `node/judge`, `node/verify`), never by a policy
     * of its own. `by`: the person it is said for, stamped on each check
     * written or changed now. Returns the speaker's claims as they stand,
     * with their checks, or why nothing was written.
     */
    async setNodeClaims(
      node: string,
      claims: readonly ClaimSpecInput[],
      who: { speaker: string; said?: boolean; by?: string; checksAsAi?: boolean },
    ): Promise<ClaimsResult<{ claims: Array<{ id: string; text: string; checks: Array<{ id: string; name: string; external: boolean; type?: string }> }> }>> {
      const at = nodeOfSubject(node);
      if (!at) return { error: `a node is named <Type>/<name> of a package's type, not "${node}"` };
      const subject: SubjectInput = { kind: "node", name: node };
      try {
        if (!Array.isArray(claims)) throw new ClaimsError("INVALID", "claims is a list: each { text, checks }");
        for (const [i, c] of claims.entries()) {
          for (const [j, k] of (Array.isArray(c?.checks) ? c.checks : []).entries()) {
            if (k?.when && k.when !== "run") throw new ClaimsError("INVALID", `claims[${i}].checks[${j}]: a node is never published: its checks run when its keeper asks (when: run)`);
            if (k?.policy && k.policy !== "manual") throw new ClaimsError("INVALID", `claims[${i}].checks[${j}]: these checks run when the node's keeper asks (policy: manual)`);
          }
        }
        if (!(await reader.subjectRefId(toSubjectRef(subject)))) throw new ClaimsError("NOT_FOUND", `node "${node}" is not in the graph`);
        await ensureNodeAboutSchemas(at.type);
      } catch (e) {
        return fail(e);
      }
      const manual: ClaimSpecInput[] = claims.map((c) => ({ ...c, checks: Array.isArray(c?.checks) ? c.checks.map((k: CheckSpecInput) => ({ ...k, policy: "manual" as const })) : c?.checks }));
      const [outcome] = await applyPackageClaims([{ subject, claims: manual }], who.speaker, {
        ...(who.said ? { said: true } : {}),
        ...(who.by ? { checksBy: who.by } : {}),
        ...(who.checksAsAi ? { checksAsAi: true } : {}),
      });
      if (outcome!.error) return { error: outcome!.error };
      const out = [];
      for (const c of await reader.claimsFor(toSubjectRef(subject))) {
        if (c.speaker_name !== who.speaker) continue;
        const checks = (await reader.checksFor(c.id)).map((k) => ({ id: k.id, name: k.name, external: isExternalCheck(k), ...(k.step_type ? { type: k.step_type } : {}) }));
        out.push({ id: c.id, text: c.claim_text, checks });
      }
      return { ok: true, claims: out };
    },

    /** Door one, part 1 — validate a publish tool's `claims` arg BEFORE the
     *  publish, so a broken contract blocks it the way a YAML error does. */
    async validateClaimsArg(claims: readonly ClaimSpecInput[] | undefined, actor: ClaimActor): Promise<{ error: string } | null> {
      if (!claims || claims.length === 0) return null;
      try {
        await normalizeClaims(claims, actor);
        return null;
      } catch (e) {
        return fail(e);
      }
    },

    /** Door one, part 2 — after the publish (see `applyClaimsArg` above). */
    applyClaimsArg: (subject: SubjectInput, claims: readonly ClaimSpecInput[] | undefined, actor: ClaimActor) => applyClaimsArg(subject, claims, actor),

    /** A package's claims about its steps and workflows, at every install (see `applyPackageClaims` above). */
    applyPackageClaims,

    async addClaim(input: { subjects: SubjectInput[]; text: string; checks: CheckSpecInput[]; sealed?: boolean }, actor: ClaimActor): Promise<ClaimsResult<{ id: string; checks: string[] }>> {
      try {
        const subjects = (input.subjects ?? []).map(toSubjectRef);
        requireConceptDoor(subjects, actor);
        await requireOwnedSubjects(subjects, actor, "adds claims to");
        const [claim] = await normalizeClaims([{ text: input.text, checks: input.checks, ...(input.sealed ? { sealed: true } : {}) }], actor, undefined, onOf(subjects));
        await ensureSubjectNodes(subjects);
        return { ok: true, ...(await writer.addClaim({ subjects, text: claim!.text, speaker: actor.publisher, checks: claim!.checks, ...(claim!.sealed ? { sealed: true } : {}) })) };
      } catch (e) {
        return fail(e);
      }
    },

    async editClaim(id: string, text: string, actor: ClaimActor): Promise<ClaimsResult<{ id: string; superseded?: string; unchanged?: true }>> {
      try {
        const claim = await requireVisibleClaim(id, actor);
        await requireConceptDoorFor([id], actor);
        requireOwnedClaim(claim, actor, "edits");
        return { ok: true, ...(await writer.editClaim(id, text, actor.publisher)) };
      } catch (e) {
        return fail(e);
      }
    },

    async retireClaim(id: string, actor: ClaimActor): Promise<ClaimsResult<{ id: string }>> {
      try {
        const claim = await requireVisibleClaim(id, actor);
        await requireConceptDoorFor([id], actor);
        requireOwnedClaim(claim, actor, "retires");
        return { ok: true, ...(await writer.retireClaim(id)) };
      } catch (e) {
        return fail(e);
      }
    },

    async attachClaim(id: string, subject: SubjectInput, actor: ClaimActor): Promise<ClaimsResult<{ id: string; attached: boolean }>> {
      try {
        const ref = toSubjectRef(subject);
        requireConceptDoor([ref], actor);
        await requireVisibleClaim(id, actor);
        await requireConceptDoorFor([id], actor);
        await requireOwnedSubjects([ref], actor, "attaches claims to");
        await ensureSubjectNodes([ref]);
        return { ok: true, ...(await writer.attachClaim(id, ref)) };
      } catch (e) {
        return fail(e);
      }
    },

    async detachClaim(id: string, subject: SubjectInput, actor: ClaimActor): Promise<ClaimsResult<{ id: string; detached: boolean }>> {
      try {
        const claim = await requireVisibleClaim(id, actor);
        await requireConceptDoorFor([id], actor);
        requireOwnedClaim(claim, actor, "detaches");
        return { ok: true, ...(await writer.detachClaim(id, toSubjectRef(subject))) };
      } catch (e) {
        return fail(e);
      }
    },

    async addCheck(claimId: string, spec: CheckSpecInput, actor: ClaimActor): Promise<ClaimsResult<{ id: string }>> {
      try {
        const includeSealed = canTouchSealed(actor);
        await requireVisibleClaim(claimId, actor);
        const subjects = await subjectsOfClaim(claimId, includeSealed);
        requireConceptDoor(subjects, actor);
        const on = onOf(subjects);
        // Fixed point 1's one exception (plans/job-claims.md §1, ruled): on a
        // job the agent may hang its instrument on the person's claim.
        if (!on.job) await requireAccessibleClaim(claimId, actor, "adds checks to");
        return { ok: true, ...(await writer.addCheck(claimId, await normalizeCheck(spec, actor, "check", await normalizeCtx(), on))) };
      } catch (e) {
        return fail(e);
      }
    },

    /** `patch` is merged over the check as it stands; the result is
     *  re-validated as a whole and written as a SUCCESSOR. */
    async editCheck(id: string, patch: CheckSpecInput, actor: ClaimActor): Promise<ClaimsResult<{ id: string; superseded?: string; unchanged?: true }>> {
      try {
        const includeSealed = canTouchSealed(actor);
        const old = await requireVisibleCheck(id, actor);
        const tested = await reader.claimsTestedBy(id, { includeSealed });
        await requireConceptDoorFor(tested.map((c) => c.id), actor);
        requireOwnedCheck(old, actor, "edits");
        const current = listingOf(old);
        const merged: CheckSpecInput = {
          type: current.type,
          config: current.config as Record<string, unknown> | undefined,
          name: current.name,
          description: current.description,
          when: current.when as RunWhen | undefined,
          policy: current.policy as CheckPolicy | undefined,
          freshnessDays: current.freshnessDays,
          sampleRate: current.sampleRate,
          ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
        };
        const subjects: SubjectRef[] = [];
        for (const c of tested) subjects.push(...(await subjectsOfClaim(c.id, includeSealed)));
        const next = await normalizeCheck(merged, actor, "check", await normalizeCtx(), onOf(subjects));
        if (sameCheck(next, old)) return { ok: true, id, unchanged: true };
        return { ok: true, ...(await writer.editCheck(id, next)) };
      } catch (e) {
        return fail(e);
      }
    },

    async retireCheck(id: string, actor: ClaimActor): Promise<ClaimsResult<{ id: string }>> {
      try {
        const includeSealed = canTouchSealed(actor);
        const check = await requireVisibleCheck(id, actor);
        await requireConceptDoorFor((await reader.claimsTestedBy(id, { includeSealed })).map((c) => c.id), actor);
        requireOwnedCheck(check, actor, "retires");
        return { ok: true, ...(await writer.retireCheck(id)) };
      } catch (e) {
        return fail(e);
      }
    },

    /** A subject's active claims, each with its checks and computed status.
     *  A Concept's status is read on `branch` when one is named (item d: its
     *  page there, the works run on it); the claims are main's, shared.
     *  Sealed claims are excluded unless `includeSealed: true` is passed. */
    async listClaims(subject: SubjectInput, opts: { branch?: string; includeSealed?: boolean; scope?: ConceptVersionScope } = {}): Promise<ClaimsResult<{ subject: SubjectInput; branch?: string; claims: ClaimListing[] }>> {
      try {
        const ref = toSubjectRef(subject);
        const branch = ref.kind === "concept" ? opts.branch : undefined;
        const scope = ref.kind === "concept" ? opts.scope : undefined;
        // A job on file with nothing claimed yet has no node, and an empty contract.
        if (ref.kind === "job") {
          if (!(await jobOnFile(ref.id))) throw new ClaimsError("NOT_FOUND", `job "${ref.id}" is not on file`);
        } else if (!(await reader.subjectRefId(ref))) throw new ClaimsError("NOT_FOUND", `${subject.kind} "${subject.name}" is not ${ref.kind === "concept" || ref.kind === "node" ? "in the graph" : "on this server"}`);
        const rows = await reader.statusFor(ref, {
          ...(branch ? { branch } : {}),
          ...(scope ? { scope } : {}),
          ...(opts.includeSealed ? { includeSealed: true } : {}),
        });
        return {
          ok: true,
          subject,
          ...(branch ? { branch } : {}),
          claims: rows.map((r) => ({
            id: r.claim.id,
            text: r.claim.claim_text,
            ...(r.claim.speaker_name ? { speaker: r.claim.speaker_name } : {}),
            ...(r.claim.sealed ? { sealed: true as const } : {}),
            status: r.status.status,
            count: r.count,
            assertedOnly: r.status.assertedOnly,
            unverified: r.status.unverified,
            openSlot: r.status.openSlot,
            ...(r.status.latest
              ? {
                  latest: {
                    ...(r.status.latest.content !== undefined ? { content: r.status.latest.content } : {}),
                    ...(r.status.latest.observed_at !== undefined ? { observedAt: r.status.latest.observed_at } : {}),
                    ...(r.status.latest.evidence_mode ? { mode: r.status.latest.evidence_mode } : {}),
                    ...(r.status.latest.check_id ? { check: r.status.latest.check_id } : {}),
                    ...(r.status.latest.source?.context?.checkVersion ? { checkVersion: r.status.latest.source.context.checkVersion } : {}),
                    ...(r.status.latest.source?.context?.by ? { by: r.status.latest.source.context.by } : {}),
                    ...(r.status.latest.source?.run_id ? { run: runOf(r.status.latest) } : {}),
                    ...latestRefs(r.status.latest),
                  },
                }
              : {}),
            slots: r.status.slots.map((slot) => {
              const e = r.evidence.find((x) => x.id === slot.evidence_id);
              return {
                evidence: slot.evidence_id,
                ...(slot.check_id ? { check: slot.check_id } : {}),
                ...(e?.description ? { question: e.description } : {}),
                ...(e?.source?.run_id ? { run: runOf(e) } : {}),
              };
            }),
            checks: r.checks.map(listingOf),
          })),
        };
      } catch (e) {
        return fail(e);
      }
    },

    /** Everything the checks said about a run-store key's runs — the run
     *  view: newest run first, each run's evidence on the workflow's claims
     *  and on the claims of the steps it executed. */
    async listRunEvidence(runKey: string, opts: { runId?: string; before?: string; limit?: number; includeSealed?: boolean } = {}): Promise<RunEvidence[]> {
      return (await reader.evidenceForRuns(runKey, opts)).map((e: RunEvidenceRow) => ({
        claim: { id: e.claim_id, text: e.claim_text },
        ...(e.about ? { subject: { kind: e.about.kind, name: e.about.name, version: e.about.content_hash } } : {}),
        verdict: e.evidence_status === "planned" ? "open" : (e.strength ?? 0) > 0 ? "supports" : "refutes",
        ...(e.evidence_status !== "planned" && e.content !== undefined ? { content: e.content } : {}),
        ...(e.evidence_status === "planned" && e.description ? { question: e.description } : {}),
        ...(e.observed_at !== undefined ? { observedAt: e.observed_at } : {}),
        ...(e.evidence_mode ? { mode: e.evidence_mode } : {}),
        ...(e.check_id ? { check: e.check_id } : {}),
        ...(e.source?.context?.checkVersion ? { checkVersion: e.source.context.checkVersion } : {}),
        ...(e.source?.context?.by ? { by: e.source.context.by } : {}),
        run: runOf(e),
      }));
    },
  };
}

/**
 * Behind `node/add-claim`, `node/set-claims`, `node/verify`, `node/judge`,
 * `node/vouch` and `node/verdicts`: claims on package-owned graph
 * nodes (`<Type>/<name>`). Who asks is read off the step's context, never
 * the input: an installed package's workflow or app is held to the graph
 * types its package declares (`graph/*.yaml`); an agent's call, or an
 * AI-written workflow's, is the AI's; only `sealedCaller` seals a claim or
 * reads the sealed ones, and anyone else's verify comes back without them.
 * Whatever the stamp, only a sealed caller writes a check that reaches a
 * sealed grader: a step's checks may be what its launcher passed in.
 *
 * ONE RULE, MANY INSTANCES (`setClaims`, `judge`, `vouch`, `verdicts`): a
 * keeper says what must hold of a node that names a kind of thing it makes,
 * and has each one it makes judged against it. The instance is a node of
 * the keeper's too (`source`, held to the same fence), and each verdict's
 * source (src/verify.ts `judgeNode`). A check said for a person runs as
 * that person, read off the call that said it: no input names whom to bill,
 * or who vouches.
 */
export function nodeClaimsCapability(deps: {
  claims: ClaimsAuthoring;
  verifier: Pick<Verifier, "verifyNode" | "judgeNode" | "vouchNode" | "verdictsOn" | "reader">;
  workspace: Pick<WorkspaceStore, "getWorkflowMetadata" | "getApp">;
  /** The graph types an installed release declares (`graphTypesResolver`). */
  graphTypesOf?: (upstream: Upstream) => Promise<string[]>;
  /** The installed packages whose release declares a type. A type is the
   *  graph's, not a package's: one more than one package declares is none
   *  of theirs to claim the nodes of. */
  typeKeepers?: (type: string) => Promise<string[]>;
}): NodeClaimsCapability {
  const typesOf = (u: Upstream) => (deps.graphTypesOf ? deps.graphTypesOf(u) : Promise.resolve(u.graphTypes ?? []));
  async function callerOf(node: string, ctx: StepContext): Promise<{ pkg?: string; isAi: boolean }> {
    let isAi = !!ctx.agentTool || !!ctx.aiAuthored;
    let pkg: string | undefined;
    const frame = ctx.frame?.workflow;
    if (frame) {
      const meta = await deps.workspace.getWorkflowMetadata(frame).catch(() => null);
      const active = meta?.versions?.[meta.active];
      if (meta?.publisher === AI_STAMP || active?.source === "agent" || active?.source === "builder") isAi = true;
      if (active?.upstream) {
        assertNodeTypeInFence(node, frame, { package: active.upstream.package, graphTypes: await typesOf(active.upstream) });
        pkg = active.upstream.package;
      }
    }
    if (ctx.app) {
      const app = await deps.workspace.getApp(ctx.app.name).catch(() => null);
      if (app?.upstream) {
        assertNodeTypeInFence(node, ctx.app.name, { package: app.upstream.package, graphTypes: await typesOf(app.upstream) });
        pkg ??= app.upstream.package;
      }
    }
    return { ...(pkg ? { pkg } : {}), isAi };
  }

  /** A package speaks for a type's nodes only while it is the one installed
   *  package that declares the type: another that ships the same
   *  `graph/<Type>.yaml` fits the graph, and would otherwise pass the fence
   *  for every node of it. Then the claims are a person's (`POST /claims`). */
  async function soleKeeper(node: string, pkg: string | undefined): Promise<void> {
    const at = nodeOfSubject(node);
    if (!pkg || !at || !deps.typeKeepers) return;
    const others = (await deps.typeKeepers(at.type)).filter((p) => p !== pkg);
    if (others.length) {
      throw new Error(`node_claims_fenced: ${at.type} is declared by ${[pkg, ...others].sort().join(" and ")}, so its nodes are no one package's: their claims are a person's to write`);
    }
  }

  /** Who speaks for a node's claims, and is its keeper when a package is:
   *  the package of the workflow or app around the call, else the calling
   *  step's own (its fence). An agent's call is the AI's. */
  async function speakerOf(nodes: readonly string[], ctx: StepContext): Promise<{ speaker: string; keeper?: string; isAi: boolean }> {
    let keeper: string | undefined;
    let isAi = false;
    for (const node of nodes) {
      const who = await callerOf(node, ctx);
      keeper ??= who.pkg ?? ctx.package;
      isAi ||= who.isAi;
      await soleKeeper(node, keeper);
    }
    return { speaker: isAi ? AI_STAMP : keeper ?? ctx.actor ?? "person", ...(keeper ? { keeper } : {}), isAi };
  }
  /** A node named `<Type>/<name>`, found. */
  async function found(node: string, what: string): Promise<{ type: string; name: string; ref: string }> {
    const at = nodeOfSubject(node);
    if (!at) throw new Error(`node_claims_fenced: ${what} is named <Type>/<name> of a package's type, not "${node}"`);
    const ref = await deps.verifier.reader.subjectRefId({ kind: "node", name: node });
    if (!ref) throw new Error(`node_claims_no_node: ${what} ${node} is not in the graph`);
    return { ...at, ref };
  }

  return Object.freeze<NodeClaimsCapability>({
    async setClaims(input, ctx) {
      const { speaker, keeper, isAi } = await speakerOf([input.node], ctx);
      return deps.claims.setNodeClaims(input.node, input.claims, {
        speaker,
        // A keeper's list is all its own; said for a person, its checks are that person's to pay for.
        ...(keeper && !isAi ? { said: true, ...(ctx.principal ? { by: ctx.principal } : {}) } : {}),
        ...(sealedCaller(ctx) ? {} : { checksAsAi: true }),
      });
    },
    async judge(input, ctx) {
      const { speaker } = await speakerOf([input.node, input.source], ctx);
      await found(input.node, "the node");
      return deps.verifier.judgeNode({
        node: input.node,
        source: await found(input.source, "the source"),
        input: input.input ?? {},
        speaker,
        ...(input.claims ? { claims: input.claims } : {}),
        ...(input.version ? { version: input.version } : {}),
      });
    },
    async vouch(input, ctx) {
      const { speaker, keeper, isAi } = await speakerOf([input.node, input.source], ctx);
      if (typeof input.supports !== "boolean") return { error: "supports is true or false" };
      return deps.verifier.vouchNode({
        node: input.node,
        source: await found(input.source, "the source"),
        speaker,
        claim: input.claim,
        ...(input.check ? { check: input.check } : {}),
        supports: input.supports,
        content: input.content,
        // Who vouches is who called: a person, else whoever keeps the node.
        by: isAi ? AI_STAMP : ctx.actor ?? ctx.principal ?? keeper ?? "person",
        ...(input.version ? { version: input.version } : {}),
      });
    },
    async verdicts(input, ctx) {
      await speakerOf([input.source], ctx);
      return deps.verifier.verdictsOn(await found(input.source, "the source"));
    },
    async addClaim(input, ctx) {
      if (input.sealed && !sealedCaller(ctx)) {
        return { error: "a sealed claim is written by a person (strut's admin page) or a sealed harness (a workflow `sealed: true`), never here" };
      }
      const { pkg, isAi } = await callerOf(input.node, ctx);
      await soleKeeper(input.node, pkg ?? ctx.package);
      const publisher = isAi ? AI_STAMP : pkg ?? ctx.package ?? ctx.actor ?? "person";
      // The checks a step writes may be its launcher's (`checks: "{{ input.checks }}"`),
      // and a launcher may be a model: only a sealed caller's may reach a sealed grader.
      return deps.claims.addClaim(
        { subjects: [{ kind: "node", name: input.node }], text: input.text, checks: input.checks, ...(input.sealed ? { sealed: true } : {}) },
        { publisher, scoped: false, ...(sealedCaller(ctx) ? {} : { checksAsAi: true }) },
      );
    },
    async verify(input, ctx) {
      const { pkg } = await callerOf(input.node, ctx);
      await soleKeeper(input.node, pkg ?? ctx.package);
      const sealed = sealedCaller(ctx);
      // The run around the call is the evidence's source; a single step's
      // (a page's, `meta/run-step`'s) is not on record yet, so the verify
      // keeps one of its own.
      const key = workflowOf(ctx);
      const r = await deps.verifier.verifyNode(input.node, {
        version: input.version,
        input: input.input,
        ...(input.claims ? { claims: input.claims } : {}),
        ...(input.explicit !== undefined ? { explicit: input.explicit } : {}),
        ...(key && key !== RUN_STEP_FLOW && ctx.runId ? { key, runId: ctx.runId } : {}),
        ...(ctx.job ? { job: ctx.job } : {}),
        ...(ctx.budgetJob ? { budgetJob: ctx.budgetJob } : {}),
        ...(ctx.principal ? { principal: ctx.principal } : {}),
        ...(sealed ? { includeSealed: true } : {}),
      });
      return sealed ? r : withoutSealed(r);
    },
  });
}
