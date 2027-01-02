/**
 * The truth layer's node contract and its read side (`plans/claims.md`).
 *
 * Three jarvis node types — a `Claim` is the statement, a `Check` is an
 * instrument that can test it, `Evidence` is what one test observed — and
 * the edges between them:
 *
 *   Claim    —ABOUT→        StrutStep | StrutWorkflow | StrutJob | Concept | StrutApp | a package's node   (stable identity)
 *   Check    —TESTS→        Claim
 *   TestCase —TESTS→        Claim                            (a case several claims may share)
 *   Claim    —EVIDENCED_BY {strength ±1}→ Evidence
 *   Evidence —PRODUCED_BY→  Check                            (absent: no check produced it)
 *   Evidence —ABOUT→        StrutStepVersion | StrutWorkflowVersion | StrutRun (a job's TURN) | Concept | StrutAppVersion | a package's node
 *   Evidence —HAS_SOURCE {context, …}→ StrutRun | a version node (a publish check's, an app's)
 *
 * An APP (plans/journey-claims.md) is the fifth: its claims are its
 * JOURNEYS, its version the published version's tree hash, and nothing runs
 * it — a journey is played when someone asks (`verifyApp`, src/verify.ts),
 * so its evidence is sourced to the version it played, as a publish check's.
 *
 * A NODE (plans/workspace-journey-claims.md) is the sixth: a node a PACKAGE
 * keeps (a workspace), named `<Type>/<name>`, whose claims are the journeys
 * strut played against what the package runs (`journeys.web` with `node`).
 * Strut names no such type. Its version is what the play recorded (the
 * commits), so it has the Concept's shape: evidence ABOUT the node, the
 * version on its source — the run that played it.
 *
 * Four run subject kinds, one rule: a run observes each thing it used, at the
 * version it used. A step and a workflow are TEMPLATES whose versions are
 * content hashes; a job (plans/job-claims.md §1–§2) is an INSTANCE whose
 * version is the turn — its newest top-level run, read from the job index —
 * and whose evidence is ABOUT that run's node; a CONCEPT is a page agents
 * read, observed by every run that opened it, whose version is a hash of
 * what that read returned (`concept-version.ts`). A Concept has no version
 * node: its evidence is ABOUT the Concept itself and carries the version on
 * its source (`SourceContext.version`).
 *
 * None of the three is a Strut type: their schemas live in the database
 * (seeded from `seed-types.ts` on both engines) and writes go through the ordinary `NodeWriter` / `EdgeWriter`, which resolve
 * them with `SchemaResolver`. This module owns what is strut's: the ids,
 * the shapes a check reads and returns, the status rule, and the reads.
 *
 * Status is COMPUTED ON READ, per (claim, subject) — `claimStatus` is one
 * pure function and no verdict is ever stored on a node. A Concept's is
 * per (claim, subject, BRANCH) (plans/concept-evals.md item d): its claims
 * are shared, main's pages and a branch's are the candidates, and the
 * evidence says which one a work used (`SourceContext.branch`). Every read here
 * skips deleted nodes and legacy muted edges (`dialect.live` / `edgeLive`):
 * a retired slot is neither evidence nor an open slot.
 *
 * The reads are written with the backend's dialect helpers (`engine.ts`),
 * so one reader serves Neo4j and a Ladybug file; what would need an
 * `OPTIONAL MATCH` or a two-type pattern is several statements joined
 * here (plans/ladybug-backend.md §2, §4). Type-only imports plus the pure
 * `typeValue`: this module never loads neo4j-driver, so `createStrut` can
 * import it on a filesystem workspace.
 */
import { createHash, randomUUID } from "node:crypto";
import type { BranchVersions } from "../branch-versions.js";
import type { CassetteMode } from "../cassette.js";
import type { JobIndex } from "../job-index.js";
import type { GraphBackend } from "./backend.js";
import { cutSql, type GraphCut } from "./cut.js";
import type { Dialect } from "./engine.js";
import { isStrutType, THING_TYPE, typeValue } from "./strut-schemas.js";
import { readConceptTreeVersion, readConceptVersion } from "./concept-version.js";
import { claimCountOf, type ClaimCount } from "./claim-stats.js";
import type { WorkSubject } from "../work.js";
import { webFixtureSchema, type WebFixture } from "../case-web.js";
import { graphSeedSchema, type GraphSeed } from "../graph-seed.js";
import {
  CLAIM_TEMPLATE_TYPE,
  parseCollectionStages,
  type ClaimType,
  type CollectionStage,
  type EvidenceKind,
  type ImpactTier,
} from "../claim-templates.js";
import { z } from "zod";

export { COMPARE_ALPHA, claimCountOf, clopperPearsonLow, compareClaimStats, fisherExactTwoSided, type ClaimCount, type CompareOutcome } from "./claim-stats.js";

/** Which version of a Concept to match Evidence against (Contract §2):
 *  - `"node"` (default): single-Concept version (`readConceptVersion`, `SourceContext.version`).
 *  - `"tree"`: whole-subtree version (`readConceptTreeVersion`, `SourceContext.treeVersion`). */
export type ConceptVersionScope = "node" | "tree";

// ── Vocabulary ──────────────────────────────────────────────────────────────

/** A Concept branch's namespace is this and its name (`BRANCH_NAMESPACE_PREFIX`,
 *  search.ts — not imported: that module loads neo4j-driver). */
const BRANCH_NAMESPACE_PREFIX = "branch-";

/** Reserved namespace holding sealed `Claim`, `Check`, and `Evidence` nodes
 *  (and their edges). Excluded from every ordinary `graph/*` read and from
 *  `meta/list-claims`; read only with explicit `includeSealed: true`. */
export const SEALED_CLAIMS_NAMESPACE = "sealed";
export const isSealedNamespace = (ns: unknown): boolean => typeof ns === "string" && ns.trim().toLowerCase() === SEALED_CLAIMS_NAMESPACE;

/** Boot: the reserved namespace must be free of anything but an eval's
 *  claims. A graph that already holds a namespace of that name (a person's,
 *  registered before it was reserved) would have its nodes hidden from every
 *  read: refused, saying so, rather than hidden. Neo4j: the registered
 *  names (one record); a Ladybug file: one node of another type. */
export async function assertSealedNamespaceFree(graph: Pick<GraphBackend, "kind" | "query">): Promise<void> {
  const taken =
    graph.kind === "ladybug"
      ? (await graph.query(`MATCH (n:Node) WHERE n.namespace = $ns AND NOT n.node_type IN $types RETURN n.node_type AS type LIMIT 1`, { ns: SEALED_CLAIMS_NAMESPACE, types: [CLAIM_TYPE, CHECK_TYPE, EVIDENCE_TYPE] })).length > 0
      : (await graph.query(`MATCH (n:NameSpace) RETURN n.data AS data`)).some((r) => JSON.stringify(r["data"] ?? "").toLowerCase().includes(`"${SEALED_CLAIMS_NAMESPACE}"`));
  if (taken) {
    throw new Error(`the graph holds a namespace named "${SEALED_CLAIMS_NAMESPACE}" of its own: strut keeps an eval's sealed claims there, and every read would hide what it holds. Move its nodes to another namespace (graph/set-namespace), or start strut with STRUT_CLAIMS=0.`);
  }
}

export const CLAIM_TYPE = "Claim";
export const CHECK_TYPE = "Check";
export const EVIDENCE_TYPE = "Evidence";
/** One input to a workflow that tests the claims it `TESTS` (src/trials.ts):
 *  a trial replays it, and every claim it tests judges the one run. */
export const TESTCASE_TYPE = "TestCase";

export const CLAIM_EDGES = {
  ABOUT: "ABOUT",
  TESTS: "TESTS",
  EVIDENCED_BY: "EVIDENCED_BY",
  PRODUCED_BY: "PRODUCED_BY",
  HAS_SOURCE: "HAS_SOURCE",
  SUPERSEDES: "SUPERSEDES",
  DERIVED_FROM: "DERIVED_FROM",
  USES_WORKFLOW: "USES_WORKFLOW",
} as const;

/** When a check fires: on an execution of the subject, or when a new
 *  version of it is published (Hive's `evaluates` split). */
export type RunWhen = "run" | "publish";
/** How often a `run` check fires (plans/claims.md §4.1). */
export type CheckPolicy = "always" | "on_change" | "sample" | "manual";
export type EvidenceMode = "observed" | "asserted";
export type EvidenceStatus = "planned" | "collected";

export const DEFAULT_FRESHNESS_DAYS = 7;

// ── Ids ─────────────────────────────────────────────────────────────────────

const EPISTEMIC_ID = /^[a-z0-9]+$/;

let lastIdMs = 0;
let lastIdSeq = 0;

/**
 * Identity for a `Claim` / `Check` — never derived from the text. Lowercase
 * alphanumerics ONLY: `node_key` is `claim-<id>` after jarvis's sanitizer
 * lowercases and drops every non-alphanumeric, so `aB-1` and `ab1` would
 * collide on one node.
 *
 * Time-sortable (ULID-style): 9 base36 chars of epoch ms, 3 of a per-process
 * sequence within that ms, 20 random — so ordering by id is ordering by
 * creation, and a contract lists in the order it was written even when its
 * claims share one `belief_valid_from` second.
 */
export function newEpistemicId(): string {
  const ms = Math.max(Date.now(), lastIdMs); // never backwards, even if the clock is
  lastIdSeq = ms === lastIdMs ? lastIdSeq + 1 : 0;
  lastIdMs = ms;
  const random = randomUUID().replace(/-/g, "").slice(0, 20);
  return `${ms.toString(36).padStart(9, "0")}${lastIdSeq.toString(36).padStart(3, "0")}${random}`;
}

export function isEpistemicId(id: unknown): id is string {
  return typeof id === "string" && EPISTEMIC_ID.test(id);
}

/**
 * `Evidence.id` for what ONE check observed at ONE path of ONE run. With
 * the node writer's `create` mode (a no-op on an existing node) this is
 * what makes a second verify pass over the same run write nothing. Planned
 * slots use the same scheme.
 */
export function evidenceId(checkId: string, runId: string, path: string): string {
  return createHash("sha256").update(`${checkId}|${runId}|${path}`, "utf8").digest("hex").slice(0, 32);
}

/** JSON with every object's keys sorted: one value, one text. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** Canonical JSON for optional `TestCase.params`, or undefined when absent/empty
 *  so `{}` and `undefined` produce the exact same `testCaseId`. */
export function canonicalParams(params?: Record<string, unknown>): string | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) return undefined;
  const keys = Object.keys(params).filter((k) => params[k] !== undefined);
  if (keys.length === 0) return undefined;
  return canonical(params);
}

/** `TestCase.id`: a hash of the workflow, its input, and optional `params`
 *  (keys in any order). Backward-compatible: when `params` is absent or empty,
 *  the hash matches `testCaseId(workflow, input)` identically.
 *  The same case is ONE node however many claims it tests, and writing it
 *  again writes nothing. Lowercase hex, as a node key needs. */
export function testCaseId(workflow: string, input: unknown, params?: Record<string, unknown>, cut?: string, start?: StartRow, person?: PersonRow): string {
  const p = canonicalParams(params);
  // A past job's case (`cut`) is its own: the same message asked at another
  // time is another case. So is one run fresh (`start`), from what it holds,
  // and one with a person who answers its turns (`person`).
  const payload = `${workflow}\n${canonical(input)}${p !== undefined ? `\n${p}` : ""}${cut ? `\ncut ${cut}` : ""}${start ? `\nstart ${canonical(start)}` : ""}${person ? `\nperson ${canonical(person)}` : ""}`;
  return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 24);
}

// ── Subjects ────────────────────────────────────────────────────────────────

/** What a claim is about: the STABLE identity, never a version. A job
 *  (plans/job-claims.md) is named by its id; its version is the turn. A
 *  Concept is named by its name, in the backend's own namespace. An app
 *  (plans/journey-claims.md) by its name; its version is the tree hash. A
 *  node a package keeps (plans/workspace-journey-claims.md) by its type and
 *  `name`, as `<Type>/<name>` (`nodeSubjectName`); its version is what the
 *  evidence's source recorded. */
export type SubjectRef =
  | { kind: "workflow"; name: string }
  | { kind: "step"; type: string }
  | { kind: "job"; id: string }
  | { kind: "concept"; name: string }
  | { kind: "app"; name: string }
  | { kind: "node"; name: string };

export const SUBJECT_KINDS: readonly SubjectRef["kind"][] = ["step", "workflow", "job", "concept", "app", "node"];

/** A graph type's name, as a package's `graph/<Type>.yaml` names it. */
const GRAPH_TYPE = /^[A-Za-z][A-Za-z0-9_]*$/;

/** A node a package keeps, as a subject's name: `Workspace/stadeum`. The
 *  type is a package's, never strut's own (`isPackageType`). */
export function nodeSubjectName(type: string, name: string): string {
  if (!GRAPH_TYPE.test(type)) throw new Error(`"${type}" is not a graph type's name`);
  if (!isPackageType(type)) throw new Error(`"${type}" is strut's own type: a node subject is a package's`);
  if (!name.trim()) throw new Error("a node subject needs the node's name");
  return `${type}/${name}`;
}

/** A node subject's type and `name`, from its name; null when it is not
 *  `<Type>/<name>` of a package's type. */
export function nodeOfSubject(name: string): { type: string; name: string } | null {
  const at = name.indexOf("/");
  const type = name.slice(0, Math.max(0, at));
  const rest = name.slice(at + 1);
  return at > 0 && isPackageType(type) && rest.trim() ? { type, name: rest } : null;
}

/** The exact version an observation was made on (`Evidence —ABOUT→`). */
export interface VersionRef {
  kind: SubjectRef["kind"];
  /** Workflow name, step type, job id, or Concept name. */
  name: string;
  /** A workflow's or step's content hash; a job's turn — the run id; a
   *  Concept's version (`concept-version.ts`). */
  content_hash: string;
}

export function subjectName(subject: SubjectRef): string {
  return subject.kind === "step" ? subject.type : subject.kind === "job" ? subject.id : subject.name;
}

/** A subject from its kind and name — the inverse of `subjectName`. */
export function subjectOf(kind: SubjectRef["kind"], name: string): SubjectRef {
  return kind === "step" ? { kind, type: name } : kind === "job" ? { kind, id: name } : { kind, name };
}

function isVersionOf(version: VersionRef | undefined, subject: SubjectRef): boolean {
  return !!version && version.kind === subject.kind && version.name === subjectName(subject);
}

interface SubjectNode {
  label: string;
  key: string;
  version: string;
  versionKey: string;
  versionHash: string | null;
}

/** The node a subject hangs off (`label`, matched by `key`), and the node
 *  one of its versions is (`version`, matched by `versionKey` = the
 *  subject's name and `versionHash` = the version). A node subject's are
 *  its own type's (`nodeOf`). */
const SUBJECT_NODE: Record<Exclude<SubjectRef["kind"], "node">, SubjectNode> = {
  workflow: { label: "StrutWorkflow", key: "name", version: "StrutWorkflowVersion", versionKey: "name", versionHash: "content_hash" },
  step: { label: "StrutStep", key: "step_type", version: "StrutStepVersion", versionKey: "step_type", versionHash: "content_hash" },
  // A job's version is the TURN (plans/job-claims.md §2): the run node, which
  // the projector stamps with the job it was launched under.
  job: { label: "StrutJob", key: "job_id", version: "StrutRun", versionKey: "job", versionHash: "run_id" },
  // A Concept keeps no node per version: evidence is ABOUT the Concept, and
  // the version it observed rides on the evidence's source.
  concept: { label: "Concept", key: "name", version: "Concept", versionKey: "name", versionHash: null },
  // An app has a workflow's shape: a node by name, a version node per tree
  // hash, `active_version` mirroring `ACTIVE_VERSION`.
  app: { label: "StrutApp", key: "name", version: "StrutAppVersion", versionKey: "name", versionHash: "content_hash" },
};

/** The kinds whose nodes are strut's own types, each read by its label. */
const TYPED_KINDS = SUBJECT_KINDS.filter((k): k is Exclude<SubjectRef["kind"], "node"> => k !== "node");

/** The labels those kinds' nodes and versions carry: a claim or evidence
 *  ABOUT any other type is about a package's node. */
const TYPED_LABELS = new Set(TYPED_KINDS.flatMap((k) => [SUBJECT_NODE[k].label, SUBJECT_NODE[k].version]));

/** Strut's own types besides its schema's (`isStrutType`): each subject
 *  kind's, the claims layer's and the base type. */
const OWN_TYPES = new Set([...TYPED_LABELS, CLAIM_TYPE, CHECK_TYPE, EVIDENCE_TYPE, TESTCASE_TYPE, THING_TYPE]);

/** Whether a node subject can be of `type`: a graph type's name that is a
 *  package's, never strut's own. Named by one of strut's (`StrutApp/x`), a
 *  node would be that app, workflow or page under another kind, and a play
 *  of its journeys would retire the claims it has. */
function isPackageType(type: string): boolean {
  return GRAPH_TYPE.test(type) && !OWN_TYPES.has(type) && !isStrutType(type);
}

/**
 * Where a subject of `kind` named `name` is in the graph, and the value its
 * key is matched with (`value`): its name, or for a node subject the node's
 * `name` under its own type's label. A node keeps no node per version: its
 * evidence is ABOUT it, the version on the source, as a Concept's. Throws on
 * a node subject's name that is not `<Type>/<name>`.
 */
function nodeOf(kind: SubjectRef["kind"], name: string): SubjectNode & { value: string } {
  if (kind !== "node") return { ...SUBJECT_NODE[kind], value: name };
  const at = nodeOfSubject(name);
  if (!at) throw new Error(`a node subject is named <Type>/<name> of a package's type, not "${name}"`);
  return { label: at.type, key: "name", version: at.type, versionKey: "name", versionHash: null, value: at.name };
}

/** A job's active version: its newest TOP-LEVEL run (no `parentRunId`) on
 *  the record, `runs` newest first as the index serves them — written at
 *  `run.start`, so a turn in flight is already the newest. Null before the
 *  first. Pure. */
export function activeTurnOf(runs: ReadonlyArray<{ runId: string; parentRunId?: string }>): string | null {
  return runs.find((r) => !r.parentRunId)?.runId ?? null;
}

/** What the reader needs of the job index (plans/job-claims.md §2): a job's
 *  run lines, for its active turn (`runs` reads the record alone — `get`
 *  is the whole view, for what writes the job's node). `createStrut` hands its `services.jobs`;
 *  a bare reader has none, and every job subject then has no active
 *  version — its claims read `stale` or `unknown`, never `supported`. */
export interface ClaimsReaderDeps {
  jobs?: { get?: JobIndex["get"]; runs?: JobIndex["runs"] };
  /** The Concept branches (src/branches.ts): when one was made, so its
   *  status counts only the works run on it since — a name made again after
   *  a drop starts clean. Without it, a branch's status counts all its
   *  name's evidence. And the versions it names (src/branch-versions.ts):
   *  what is active on it. */
  branches?: { get(name: string): Promise<{ createdAt: string; versions?: BranchVersions } | null> };
}

// ── The check contract ──────────────────────────────────────────────────────

/**
 * What a `run` check reads: the subject IS the check step's run input, so a
 * check's config templates say `{{ input.output.quote }}` — no new template
 * root. `input` is the step's RESOLVED CONFIG (what the runner records on
 * `step.start`); for a workflow it is the run's input, with the param
 * overrides beside it as `params`. A step that errored
 * has `error` and no `output`, so "fails loudly on a private video" is
 * checkable.
 */
export interface RunCheckSubject {
  input: unknown;
  /** A workflow subject's param overrides (`run.start.params`). */
  params?: Record<string, unknown>;
  output?: unknown;
  error?: { message: string; stack?: string };
  runId: string;
  /** Event path of the observed step (`wf/compute_times`, with the
   *  iteration for a loop body); the workflow's own path for a workflow. */
  path: string;
  artifactsDir?: string;
  cassette?: CassetteMode;
  /** A CONCEPT subject's check reads the run that opened the Concept's page
   *  as a workflow's check reads its run (`input`, `params`, `output` or
   *  `error`), and these beside it. The Concept the claim is about, by name. */
  concept?: string;
  /** Every Concept whose page the run opened, by name, in the order first
   *  opened: what a claim about ROUTING reads. "A turn that writes a message
   *  opens Communication Style" sits on the page that LISTS it, since a run
   *  that skipped a page never observes it. */
  concepts?: string[];
  /** The job the run was launched under, when it was. */
  job?: string;
  /** Where the run's files are: its job's directory, else its artifacts. */
  dir?: string;
  /** A CONCEPT subject's check reads a WORK (src/work.ts): the root run is
   *  `input`, `output`, `error` above, and this is every run in the work —
   *  in order, how each came about, the pages each opened, its files'
   *  folder — with `concepts` every page the work opened. */
  work?: WorkSubject;
}

/** What a `publish` check reads: the new version's source. */
export type PublishCheckSubject = { source: string } | { yaml: string };

/**
 * What a check step returns. A check never throws on a failed assertion —
 * it returns `supports: false`. (A bare `exec` with no JSON on stdout maps
 * from its exit code instead; a check that cannot run yields NO evidence.)
 */
export interface CheckResult {
  supports: boolean;
  /** What was observed — one bounded string. */
  content: string;
  locator?: { path?: string; start_time?: number; end_time?: number; url?: string };
  /** A model's judgment decided it (a journey's `judge`): the evidence is
   *  `asserted` whatever the check's step is. */
  asserted?: boolean;
}

/** What a check returns instead when it ran but says nothing about the
 *  subject (a journey whose throwaway strut would not start): no evidence,
 *  and this is why. */
export interface CheckNotEvaluated {
  notEvaluated: string;
}

/** `HAS_SOURCE.context` is ONE `?string` in jarvis's schema; strut writes
 *  this object into it as JSON. */
export interface SourceContext {
  /** The observed step's event path. Unused for a job subject. */
  path?: string;
  /** A Concept subject's evidence: the version of the Concept the run read
   *  (`AccessedNode.version`). There is no version node to point `ABOUT` at,
   *  so this is where a reader finds it. A node subject's: the version the
   *  play recorded (a hash of `commits`). */
  version?: string;
  /** A Concept subject's whole-tree version (`readConceptTreeVersion`, Contract §2):
   *  hashed over the Concept and all live `PARENT_OF` descendants. Matched when
   *  `scope === "tree"` so grandchild edits invalidate prior verdicts. */
  treeVersion?: string;
  /** Read-only provenance of remote peer Concepts accessed during the work
   *  (Contract §2, Q3 ruling): `"<peer>:<name>" -> "<version>"`. */
  remoteConcepts?: Record<string, string>;
  /** A node subject's evidence (plans/workspace-journey-claims.md): the
   *  commit each repository was at when it was played. */
  commits?: Record<string, string>;
  /** The Concept BRANCH the source run was on (src/branches.ts; its
   *  `run.start.branch`), absent on main. A Concept's version alone cannot
   *  tell main's page from a branch's — an unedited copy has main's — so this
   *  is what a Concept's status per branch reads (`claimStatus`). Every
   *  evidence a run on a branch is the source of carries it. */
  branch?: string;
  /** The source run was a TRIAL (`RunTrial`, src/trials.ts): a replay of a
   *  `TestCase`, not a person's work. `case`: that TestCase's id, on the
   *  evidence of each claim it tests. */
  trial?: true;
  case?: string;
  /** A job subject's evidence (plans/job-claims.md §2): the turn observed —
   *  the run id the `ABOUT` edge points at, for readers that do not follow
   *  the edge. */
  turn?: string;
  cassette?: CassetteMode;
  /** The code that actually ran under the check (a custom step's version;
   *  for `subflow`, the child's name and resolved version). */
  checkVersion?: string;
  /** Names the model on a judged (`asserted`) result. */
  model?: string;
  /** Who filled a slot or vouched: `person`, `ai`, a chat/session id. */
  by?: string;
  /** An app's evidence (plans/journey-claims.md): the mode the journey was
   *  played in (`free` | `full`), and the job whose files hold its
   *  walkthrough, when it was played under one. */
  mode?: string;
  job?: string;
  /** Shared batch identifier for multi-evidence (`evidence[]`) items written by
   *  one check/collector execution so `claimStatus` evaluates them together. */
  batch?: string;
  /** Metadata for a restart-safe delayed observation stage persisted on a
   *  planned `Evidence` node (`plans/claim-templates.md` §8). */
  delayedStage?: DelayedStageContext;
  [key: string]: unknown;
}

/** Durable metadata stored on a delayed planned `Evidence` node's source context. */
export interface DelayedStageContext {
  stage: string;
  dueAt: string;
  windowStart: string;
  windowEnd: string;
  subject: { kind: SubjectRef["kind"]; name: string };
  version: string;
  checkId?: string;
  templateId?: string;
  workflow?: string;
  evidenceKind?: EvidenceKind | string;
  estimatedCostUsd?: number;
  reliabilityErrorBar?: number;
  minImpactUsd?: number;
  delayHours?: number;
  windowHours?: number;
  workflowInput?: Record<string, unknown>;
}

// ── Rows ────────────────────────────────────────────────────────────────────
// Attribute names as stored (datetimes are epoch SECONDS, like every
// jarvis `datetime`).

export interface ClaimRow {
  ref_id: string;
  id: string;
  /** The sentence, bounded (jarvis's required title). */
  name: string;
  claim_text: string;
  /** Who asserts it — strut's `publisher` stamp (`ai`, a person, a seeder). */
  speaker_name?: string;
  belief_valid_from?: number;
  /** Set = retired or superseded. ACTIVE = unset. */
  belief_valid_to?: number;
  /** True when the Claim lives in `SEALED_CLAIMS_NAMESPACE` (`"sealed"`). */
  sealed?: true;
  /** Optional ClaimTemplate / impact gating fields (`plans/claim-templates.md` §3). */
  claim_type?: ClaimType | string;
  impact_unit_usd?: number;
  impact_frequency?: number;
  impact_total_usd?: number;
  impact_tier?: ImpactTier | string;
  evidence_budget_usd?: number;
}

/** A `TestCase` as read: its workflow, that workflow's input, optional `params`
 *  overrides, and when it was first written (epoch ms), which is the order a
 *  claim lists them in. */
export interface TestCaseRow {
  ref_id: string;
  /** The `TESTS` edge to the claim it was read for. */
  edge_ref_id: string;
  id: string;
  name?: string;
  workflow: string;
  input: Record<string, unknown>;
  params?: Record<string, unknown>;
  /** A past job's case: when that job was asked (`Case.cut`). */
  cut?: string;
  /** The pages the case read (`Case.pages`): its past job's and its runs'. */
  pages?: string[];
  /** With a `cut`: the pages that job's own turn read (`Case.read`). */
  read?: string[];
  /** Run in a fresh strut holding these (`Case.start`). */
  start?: StartRow;
  /** Who the work is for, a stand-in answering its turns (`Case.person`). */
  person?: PersonRow;
  created_at: number;
}

export interface CheckRow {
  ref_id: string;
  id: string;
  name: string;
  /** Required on an external check: what to look at, and why code cannot. */
  description?: string;
  /** A registry step type. ABSENT = an external check. */
  step_type?: string;
  /** JSON config for that step. */
  step_config?: string;
  run_when?: RunWhen | string;
  policy?: CheckPolicy | string;
  freshness_days?: number;
  sample_rate?: number;
  publisher?: string;
  /** When the check was written, epoch SECONDS: the node's core
   *  `created_at` (ms), as checks have always reported it. */
  created_at: number;
  /** Set = retired or superseded. ACTIVE = unset. */
  retired_at?: number;
  /** True when the Check lives in `SEALED_CLAIMS_NAMESPACE` (`"sealed"`). */
  sealed?: true;
  /** Optional evidence timing, cost, and reliability fields (`plans/claim-templates.md` §3). */
  evidence_kind?: EvidenceKind | string;
  estimated_cost_usd?: number;
  reliability_error_bar?: number;
  collect_delay_hours?: number;
  observation_window_hours?: number;
}

export function isExternalCheck(check: Pick<CheckRow, "step_type">): boolean {
  return !check.step_type;
}

/** One `Evidence` node with what its edges say about it. */
export interface EvidenceRow {
  ref_id: string;
  id: string;
  name: string;
  description?: string;
  content?: string;
  evidence_mode?: EvidenceMode | string;
  evidence_status?: EvidenceStatus | string;
  observed_at?: number;
  /** Epoch MILLISECONDS (the node's core `created_at`) — the ordering
   *  fallback for evidence an outside system wrote without `observed_at`. */
  created_at?: number;
  /** The claim whose `EVIDENCED_BY` edge reached this node. */
  claim_id: string;
  /** `EVIDENCED_BY.strength`: > 0 supports, < 0 refutes; absent on a slot. */
  strength?: number;
  /** ref_id of that `EVIDENCED_BY` edge — what muting a slot mutes. */
  edge_ref_id?: string;
  /** `PRODUCED_BY` target; absent when no check produced it. */
  check_id?: string;
  /** `ABOUT` target, when it is a strut version node. */
  about?: VersionRef;
  /** `HAS_SOURCE` target + edge properties. */
  source?: {
    ref_id: string;
    node_type?: string;
    run_id?: string;
    /** The run-store key of that run: a workflow name, or `step:<type>`. */
    run_key?: string;
    context?: SourceContext;
    start_time?: number;
    end_time?: number;
    post_url?: string;
  };
}

/** An `EvidenceRow` read from the run side, with the text of the claim it
 *  is evidence for. */
export interface RunEvidenceRow extends EvidenceRow {
  claim_text: string;
}

/** A `ClaimTemplate` node as read from the graph, with parsed stages and its
 *  linked `USES_WORKFLOW` collector name (if any). */
export interface ClaimTemplateRow {
  ref_id: string;
  id: string;
  name: string;
  description?: string;
  claim_type: ClaimType | string;
  subject_kinds?: string[];
  default_impact_tier?: ImpactTier | string;
  budget_ratio?: number;
  collection_stages: CollectionStage[];
  tinker_enabled?: boolean;
  tinker_model_id?: string;
  publisher?: string;
  retired_at?: number;
  /** Linked `USES_WORKFLOW` `StrutWorkflow.name`, when present. */
  workflow?: string;
}

/** A planned delayed-stage `Evidence` node whose due timestamp has arrived. */
export interface DueDelayedEvidenceRow {
  evidence: EvidenceRow;
  claim: ClaimRow;
  check: CheckRow | null;
}

// ── Status ──────────────────────────────────────────────────────────────────

export type ClaimStatusValue = "supported" | "refuted" | "stale" | "unknown";

export interface ClaimStatus {
  status: ClaimStatusValue;
  /** The verdict rests on no `observed` evidence — only a model's or a
   *  person's word. False while `unknown`. */
  assertedOnly: boolean;
  /** Active checks with no counted evidence ABOUT the active version. */
  unverified: number;
  /** A planned slot is waiting on someone for this (claim, subject). */
  openSlot: boolean;
  slots: Array<{ evidence_id: string; check_id?: string }>;
  /** The newest evidence carrying the verdict (any counted evidence when
   *  `stale`); absent while `unknown`. */
  latest?: EvidenceRow;
}

export interface ClaimStatusInput {
  claim: Pick<ClaimRow, "id">;
  /** Checks that TEST this claim; retired ones are ignored. */
  checks: ReadonlyArray<Pick<CheckRow, "id" | "retired_at">>;
  subject: SubjectRef;
  evidence: readonly EvidenceRow[];
  /** Content hash of the subject's active version, or null when it has none.
   *  On a branch, its own page's (`ClaimsReader.activeVersion`). */
  activeVersion: string | null;
  /** A status is read where its verdicts were made (specs/EVAL_SPEC.md
   *  §4): main (absent) counts only evidence whose source ran on main, a
   *  branch only its own (`SourceContext.branch`), for a Concept, a
   *  workflow or a step (`PER_BRANCH`). The other kinds ignore it. */
  branch?: string;
  /** On a branch: when it was made, epoch ms. Evidence whose source run
   *  started before (run ids are ms start times) is an earlier branch's of
   *  the same name, made and dropped, and does not count. */
  since?: number;
  /** For a Concept subject: `"node"` (default) matches `SourceContext.version`,
   *  `"tree"` matches `SourceContext.treeVersion` (Contract §2). */
  scope?: ConceptVersionScope;
}

const NO_CHECK = "";

/** The subjects whose status is read per branch: what a run does (a page it
 *  reads, a workflow or a step it runs), which a branch's pages and params
 *  change. A job, an app and a node are things that exist, each its own,
 *  counted wherever it was judged. */
const PER_BRANCH: ReadonlySet<SubjectRef["kind"]> = new Set(["concept", "workflow", "step"]);

/** The Concept branch an evidence's source run was on; undefined: main. */
export function evidenceBranch(e: Pick<EvidenceRow, "source">): string | undefined {
  const b = e.source?.context?.branch;
  return typeof b === "string" && b ? b : undefined;
}

/** When the evidence was observed, epoch SECONDS (`observed_at`, else when it was written). */
const observedSeconds = (e: EvidenceRow) => (typeof e.observed_at === "number" ? e.observed_at : Math.floor((e.created_at ?? 0) / 1000));

/** Does the evidence count where a Concept's status is read: from a run on
 *  `where.branch` (none: main), and on a branch from a run that started
 *  after it was made (a run id that is no time: observed since). */
export function evidenceOn(e: EvidenceRow, where: { branch?: string; since?: number }): boolean {
  if (evidenceBranch(e) !== (where.branch || undefined)) return false;
  if (!where.branch || where.since === undefined) return true;
  const started = Number(e.source?.run_id);
  return Number.isFinite(started) && started > 0 ? started >= where.since : observedSeconds(e) >= Math.floor(where.since / 1000);
}

/**
 * Newest first. `observed_at` is epoch SECONDS (every jarvis datetime is),
 * and two runs — a pass, then the regression — easily land in one second,
 * so ties fall through to millisecond keys: the source run's id (run ids
 * are ms timestamps), then when the node was written, then the id.
 */
export function newestFirst(a: EvidenceRow, b: EvidenceRow): number {
  const runMs = (e: EvidenceRow) => {
    const n = Number(e.source?.run_id);
    return Number.isFinite(n) ? n : 0;
  };
  return (
    observedSeconds(b) - observedSeconds(a) ||
    runMs(b) - runMs(a) ||
    (b.created_at ?? 0) - (a.created_at ?? 0) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

/**
 * The status rule (plans/claims.md, "Status is computed on read").
 *
 * Streams: one per ACTIVE check, plus one for evidence no check produced.
 * Counted evidence is `collected`, carries a non-zero strength, hangs off
 * THIS claim node (a superseded claim's evidence stays on the old node),
 * is ABOUT a version of THIS subject, and was not produced by a retired
 * check — a changed instrument has measured nothing yet. A `planned` slot
 * is a question, never evidence.
 *
 * A stream's latest MEASUREMENT is its newest counted evidence together
 * with everything else that stream observed in the same source run: a
 * `foreach` body yields one Evidence per iteration, and the last iteration
 * passing must not paper over an earlier one failing. On a JOB subject the
 * newest alone is the measurement: its version is the run, and a re-verify
 * of the same turn appends a new one.
 *
 *   any latest is ABOUT the active version and refutes    → refuted
 *   else any latest is ABOUT the active version, supports → supported
 *   else any latest exists (all about older versions)     → stale
 *   else                                                  → unknown
 *
 * A refutation on the current version always wins, so a second check can
 * never paper over a failing one.
 *
 * A status is per branch (plans/concept-evals.md item d, specs/EVAL_SPEC.md
 * §4): only the evidence of works run where it is read counts — main's on
 * main, a branch's on that branch (`evidenceOn`) — and a Concept's active
 * version is that side's page. One bad trial on a branch never marks main's
 * claim refuted, on a page, a workflow or a step (`PER_BRANCH`).
 */
export function claimStatus(input: ClaimStatusInput): ClaimStatus {
  const { subject, activeVersion } = input;
  const { active, mine, counted } = measured(input);

  const slots = mine
    .filter((e) => e.evidence_status === "planned")
    .sort(newestFirst)
    .map((e) => ({ evidence_id: e.id, ...(e.check_id ? { check_id: e.check_id } : {}) }));

  const streams = new Map<string, EvidenceRow[]>();
  for (const e of counted) {
    const k = e.check_id ?? NO_CHECK;
    streams.set(k, [...(streams.get(k) ?? []), e]);
  }
  const latest: EvidenceRow[] = [];
  for (const stream of streams.values()) {
    stream.sort(newestFirst);
    // One MEASUREMENT is the newest evidence with everything the stream
    // observed in the same source run (a foreach body yields one per
    // iteration). A job's stream has one evidence per pass, and an explicit
    // re-verify of the same turn is a NEW measurement of that run
    // (plans/job-claims.md §2) — the newest alone decides.
    const run = stream[0]!.source?.run_id;
    const batch = typeof stream[0]!.source?.context?.batch === "string" ? stream[0]!.source.context.batch : undefined;
    if (batch) {
      latest.push(...stream.filter((e) => e.source?.context?.batch === batch));
    } else {
      latest.push(...(run && subject.kind !== "job" ? stream.filter((e) => e.source?.run_id === run) : [stream[0]!]));
    }
  }

  const versionOf = (e: EvidenceRow) =>
    subject.kind === "concept" && input.scope === "tree"
      ? e.source?.context?.treeVersion
      : e.about?.content_hash;
  const onActive = (e: EvidenceRow) => activeVersion !== null && versionOf(e) === activeVersion;
  const current = latest.filter(onActive);
  const refuting = current.filter((e) => e.strength! < 0);
  const supporting = current.filter((e) => e.strength! > 0);
  const status: ClaimStatusValue = refuting.length ? "refuted" : supporting.length ? "supported" : latest.length ? "stale" : "unknown";
  const deciding = (status === "refuted" ? refuting : status === "supported" ? supporting : latest).sort(newestFirst);

  const verifiedChecks = new Set(counted.filter(onActive).map((e) => e.check_id));
  return {
    status,
    assertedOnly: deciding.length > 0 && !deciding.some((e) => e.evidence_mode === "observed"),
    unverified: [...active].filter((id) => !verifiedChecks.has(id)).length,
    openSlot: slots.length > 0,
    slots,
    ...(deciding[0] ? { latest: deciding[0] } : {}),
  };
}

/** What `claimStatus` reads: the claim's evidence about the subject from
 *  its active checks (on the side a Concept is read on), and of it the
 *  COUNTED — collected, with a verdict. `ClaimsReader.scoped` asks the
 *  database the same, so a read hands this only rows it keeps. */
function measured(input: ClaimStatusInput): { active: Set<string>; mine: EvidenceRow[]; counted: EvidenceRow[] } {
  const { claim, subject } = input;
  const active = new Set(input.checks.filter((k) => k.retired_at === undefined || k.retired_at === null).map((k) => k.id));
  const mine = input.evidence.filter(
    (e) =>
      e.claim_id === claim.id &&
      isVersionOf(e.about, subject) &&
      (e.check_id === undefined || active.has(e.check_id)) &&
      (!PER_BRANCH.has(subject.kind) || evidenceOn(e, input)),
  );
  const counted = mine.filter((e) => e.evidence_status === "collected" && typeof e.strength === "number" && e.strength !== 0);
  return { active, mine, counted };
}

/** One verdict of a `TestCase` run on a side's active version (used for
 *  pure read-side per-case and suite `pass_rate` rollups in `compare`). */
export interface CaseRunVerdict {
  caseId: string;
  runId: string;
  workflow?: string;
  supports: boolean;
}

/** One side of a COMPARE (plans/concept-evals.md item d): a claim's status
 *  where it is read — main, or a branch — and what the works judged there
 *  said. `supports` / `refutes` count the verdicts on that side's CURRENT
 *  Concept (or subtree when `scope: "tree"`), counted by the database; `count`
 *  carries `{ passed, judged, low }` (one-sided 95% Clopper–Pearson lower bound);
 *  `works` is the newest verdicts there, any version, newest first (`ClaimsReader.compareFor`). */
export interface ClaimSide {
  /** The Concept's (or subtree's, for `scope: "tree"`) version on that side; null: absent. */
  version: string | null;
  status: ClaimStatus;
  supports: number;
  refutes: number;
  count: ClaimCount;
  works: EvidenceRow[];
  /** All collected current-version verdicts on this side that name a `TestCase`,
   *  unbounded by the `works` display cap, for per-case & suite `pass_rate` rollups. */
  caseVerdicts: CaseRunVerdict[];
}

/** Where a Concept's status is read (`ClaimsReader.scopeOf`): main (no
 *  branch), or a branch, counted from when it was made. */
export interface ClaimScope {
  branch?: string;
  since?: number;
}

// ── Reads ───────────────────────────────────────────────────────────────────

const CLAIM_FIELDS = [
  "ref_id", "id", "name", "claim_text", "speaker_name", "belief_valid_from", "belief_valid_to", "namespace",
  "claim_type", "impact_unit_usd", "impact_frequency", "impact_total_usd", "impact_tier", "evidence_budget_usd",
] as const;
const CHECK_FIELDS = [
  "ref_id", "id", "name", "description", "step_type", "step_config", "run_when", "policy", "freshness_days",
  "sample_rate", "publisher", "created_at", "retired_at", "namespace",
  "evidence_kind", "estimated_cost_usd", "reliability_error_bar", "collect_delay_hours", "observation_window_hours",
] as const;
const TESTCASE_FIELDS = ["ref_id", "id", "name", "case_workflow", "case_input", "case_params", "case_cut", "case_pages", "case_read", "case_start", "case_person", "created_at"] as const;
const EVIDENCE_FIELDS = [
  "ref_id", "id", "name", "description", "content", "evidence_mode", "evidence_status", "observed_at", "created_at",
  "evidence_kind", "collection_cost_usd", "confidence_interval",
] as const;
const CLAIM_TEMPLATE_FIELDS = [
  "ref_id", "id", "name", "description", "claim_type", "subject_kinds", "default_impact_tier", "budget_ratio",
  "collection_stages", "tinker_enabled", "tinker_model_id", "publisher", "retired_at",
] as const;

function compact<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (v !== null && v !== undefined) out[k] = v;
  return out as T;
}

/** A Claim as read: derives `sealed: true` when it lives in `SEALED_CLAIMS_NAMESPACE`. */
function claimRow(row: Record<string, unknown>): ClaimRow {
  const raw = compact<Record<string, unknown>>(row);
  const ns = raw["namespace"];
  delete raw["namespace"];
  if (ns === SEALED_CLAIMS_NAMESPACE) raw["sealed"] = true;
  return raw as unknown as ClaimRow;
}

/** A Check as read: its core `created_at` (ms) in the seconds a check reports,
 *  and `sealed: true` when it lives in `SEALED_CLAIMS_NAMESPACE`. */
function checkRow(row: Record<string, unknown>): CheckRow {
  const raw = compact<Record<string, unknown>>(row);
  const ns = raw["namespace"];
  delete raw["namespace"];
  if (ns === SEALED_CLAIMS_NAMESPACE) raw["sealed"] = true;
  const out = raw as unknown as CheckRow;
  if (typeof out.created_at === "number") out.created_at = Math.floor(out.created_at / 1000);
  return out;
}

function parseContext(raw: unknown): SourceContext | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as SourceContext;
  } catch {
    // An outside system's free-text context.
  }
  return { path: raw };
}

export interface SubjectLedgerRow {
  claim: ClaimRow;
  checks: CheckRow[];
  status: ClaimStatus;
  /** Count of collected verdicts on the subject's active version with one-sided
   *  95% Clopper–Pearson lower bound (`plans/claim-trials.md` §2; Contract §3). */
  count: ClaimCount;
  /** Everything the status was computed from (slots included), newest first. */
  evidence: EvidenceRow[];
}

/**
 * Reads over the claim graph, scoped to the backend's namespace. Exists
 * only on a graph-backed workspace — see `claimsReaderFor`.
 */
export class ClaimsReader {
  constructor(
    private readonly graph: Pick<GraphBackend, "query" | "namespace" | "dialect">,
    private readonly deps: ClaimsReaderDeps = {},
  ) {}

  private get ns(): string {
    return this.graph.namespace;
  }

  private get d(): Dialect {
    return this.graph.dialect;
  }

  /** Namespaces where Claims, Checks, and Evidence are read from: this
   *  backend's own namespace, plus `SEALED_CLAIMS_NAMESPACE` only when
   *  explicitly requested via `includeSealed: true`. */
  private claimNamespaces(includeSealed?: boolean): string[] {
    return includeSealed && this.ns !== SEALED_CLAIMS_NAMESPACE ? [this.ns, SEALED_CLAIMS_NAMESPACE] : [this.ns];
  }

  /** Content hash of the subject's active version; null when the subject
   *  does not exist or has none. For a job: its active TURN, from the job
   *  index (`activeTurnOf`) — null without an index, or with no record. For
   *  a Concept: what opening its page returns now (`readConceptVersion`) —
   *  on `branch`, the branch's page of that name (none there: null). For a
   *  workflow or a step on `branch`: the version it names, if it names one. For a
   *  NODE a package keeps: the newest version any evidence about it recorded
   *  (`newestNodeVersion`) — strut cannot read the version of what the
   *  package runs, so a claim reads `stale` once a later play saw another
   *  one without it. */
  async activeVersion(subject: SubjectRef, branch?: string, opts: { includeSealed?: boolean; scope?: ConceptVersionScope } = {}): Promise<string | null> {
    if (subject.kind === "job") {
      const runs = await this.deps.jobs?.runs?.(subject.id);
      return runs ? activeTurnOf(runs) : null;
    }
    if (subject.kind === "concept") {
      const ref = branch ? await this.pageOn(subject.name, branch) : await this.subjectRefId(subject);
      if (!ref) return null;
      return opts.scope === "tree" ? readConceptTreeVersion(this.graph, ref) : readConceptVersion(this.graph, ref);
    }
    if (subject.kind === "node") return this.newestNodeVersion(subject, opts);
    const n = SUBJECT_NODE[subject.kind];
    const d = this.d;
    const name = subjectName(subject);
    const named = branch && subject.kind !== "app" ? (await this.deps.branches?.get(branch))?.versions?.[`${subject.kind}s`] : undefined;
    const label = named && Object.hasOwn(named, name) ? named[name] : undefined;
    // A label published over keeps its first version, for this as for a run (`versionByLabel`).
    const rows = await (label
      ? this.graph.query(
          `MATCH ${d.node("s", n.version, { namespace: "$ns", [n.versionKey]: "$name", version_label: "$label" })} WHERE ${d.live("s")}
           RETURN s.content_hash AS v ORDER BY s.published_at LIMIT 1`,
          { ns: this.ns, name, label },
        )
      : this.graph.query(
          `MATCH ${d.node("s", n.label, { namespace: "$ns", [n.key]: "$name" })} WHERE ${d.live("s")}
           RETURN s.active_version AS v LIMIT 1`,
          { ns: this.ns, name },
        ));
    const v = rows[0]?.["v"];
    return typeof v === "string" && v ? v : null;
  }

  /** The version the newest collected evidence about a node recorded on its
   *  source (`SourceContext.version`), or null before the first. Ties within
   *  the same second break by `created_at` (ms) then `src.run_id`. */
  private async newestNodeVersion(subject: Extract<SubjectRef, { kind: "node" }>, opts: { includeSealed?: boolean } = {}): Promise<string | null> {
    const n = nodeOf(subject.kind, subject.name);
    const d = this.d;
    const created = d.kind === "neo4j" ? "e.date_added_to_graph" : "e.created_at";
    const rows = await this.graph.query(
      `MATCH ${d.node("e", EVIDENCE_TYPE)}-[ab:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("s", n.label, { namespace: "$ns", [n.key]: "$name" })}, (e)-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(src)
       WHERE e.namespace IN $claimNs AND ${d.live("e")} AND ${d.edgeLive("ab")} AND ${d.live("s")} AND ${d.edgeLive("hs")} AND e.evidence_status = 'collected' AND hs.context CONTAINS '"version":'
       RETURN hs.context AS context, coalesce(e.observed_at, 0) AS t, coalesce(${created}, 0) AS c_at, coalesce(src.run_id, '') AS rid
       ORDER BY t DESC, c_at DESC, rid DESC LIMIT 1`,
      { ns: this.ns, claimNs: this.claimNamespaces(opts.includeSealed), name: n.value },
    );
    const v = rows[0] ? parseContext(rows[0]["context"])?.version : undefined;
    return typeof v === "string" && v ? v : null;
  }

  /** `ref_id` of a subject's STABLE node, or null when the workspace has no
   *  such step / workflow (built-in steps have no node), or the job has not
   *  been projected yet (`ensureJobNode`, graph/projector.ts). */
  async subjectRefId(subject: SubjectRef): Promise<string | null> {
    const n = nodeOf(subject.kind, subjectName(subject));
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("s", n.label, { namespace: "$ns", [n.key]: "$name" })} WHERE ${d.live("s")} RETURN s.ref_id AS r LIMIT 1`,
      { ns: this.ns, name: n.value },
    );
    return typeof rows[0]?.["r"] === "string" ? (rows[0]!["r"] as string) : null;
  }

  /** `ref_id` of the page named `name` on a Concept branch (its namespace,
   *  `branch-<branch>`, src/branches.ts), or null: what a run on that branch
   *  opens by the name a claim is about. */
  async pageOn(name: string, branch: string): Promise<string | null> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("s", SUBJECT_NODE.concept.label, { namespace: "$ns", name: "$name" })} WHERE ${d.live("s")} RETURN s.ref_id AS r LIMIT 1`,
      { ns: `${BRANCH_NAMESPACE_PREFIX}${branch}`, name },
    );
    return typeof rows[0]?.["r"] === "string" ? (rows[0]!["r"] as string) : null;
  }

  /** Where a Concept's status is read (`claimStatus`'s `branch` and
   *  `since`): main, or a branch counted from when it was made. */
  async scopeOf(branch?: string): Promise<{ branch?: string; since?: number }> {
    if (!branch) return {};
    const made = await this.deps.branches?.get(branch).catch(() => null);
    const ms = made ? Date.parse(made.createdAt) : NaN;
    return { branch, ...(Number.isFinite(ms) ? { since: ms } : {}) };
  }

  /** `ref_id` of the version node a `VersionRef` names, or null. For a
   *  job: the turn's `StrutRun`, stamped with the job. For a Concept or a
   *  node: the node itself, whatever the version. */
  async versionRefId(version: VersionRef): Promise<string | null> {
    const n = nodeOf(version.kind, version.name);
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("v", n.version, { namespace: "$ns", [n.versionKey]: "$name", ...(n.versionHash ? { [n.versionHash]: "$hash" } : {}) })} WHERE ${d.live("v")} RETURN v.ref_id AS r LIMIT 1`,
      { ns: this.ns, name: n.value, ...(n.versionHash ? { hash: version.content_hash } : {}) },
    );
    return typeof rows[0]?.["r"] === "string" ? (rows[0]!["r"] as string) : null;
  }

  /** One claim by id (active or not), or null. */
  async getClaim(id: string, opts: { includeSealed?: boolean } = {}): Promise<ClaimRow | null> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE, { id: "$id" })} WHERE c.namespace IN $claimNs AND ${d.live("c")} RETURN ${d.project("c", CLAIM_FIELDS)} AS claim LIMIT 1`,
      { claimNs: this.claimNamespaces(opts.includeSealed), id },
    );
    return rows.length ? claimRow(rows[0]!["claim"] as Record<string, unknown>) : null;
  }

  /** One check by id (active or not), or null. */
  async getCheck(id: string, opts: { includeSealed?: boolean } = {}): Promise<CheckRow | null> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("k", CHECK_TYPE, { id: "$id" })} WHERE k.namespace IN $claimNs AND ${d.live("k")} RETURN ${d.project("k", CHECK_FIELDS)} AS chk LIMIT 1`,
      { claimNs: this.claimNamespaces(opts.includeSealed), id },
    );
    return rows.length ? checkRow(rows[0]!["chk"] as Record<string, unknown>) : null;
  }

  /** The subjects a claim is attached to (live `ABOUT` edges), with the
   *  edge's ref_id — what `detach` mutes. Steps first, then workflows, then
   *  jobs, then Concepts, then apps, then a package's nodes, each by name. */
  async subjectsOf(claimId: string, opts: { includeSealed?: boolean } = {}): Promise<Array<{ subject: SubjectRef; ref_id: string; edge_ref_id: string }>> {
    const d = this.d;
    const claimNs = this.claimNamespaces(opts.includeSealed);
    const out: Array<{ subject: SubjectRef; ref_id: string; edge_ref_id: string }> = [];
    for (const kind of TYPED_KINDS) {
      const n = SUBJECT_NODE[kind];
      const rows = await this.graph.query(
        `MATCH ${d.node("c", CLAIM_TYPE, { id: "$id" })}-[a:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("s", n.label)}
         WHERE c.namespace IN $claimNs AND ${d.edgeLive("a")} AND ${d.live("s")}
         RETURN s.\`${n.key}\` AS name, s.ref_id AS ref_id, a.ref_id AS edge_ref_id`,
        { claimNs, id: claimId },
      );
      out.push(
        ...rows
          .map((r) => ({ subject: subjectOf(kind, String(r["name"])), ref_id: String(r["ref_id"]), edge_ref_id: String(r["edge_ref_id"]) }))
          .sort((a, b) => subjectName(a.subject).localeCompare(subjectName(b.subject))),
      );
    }
    // A package's nodes: ABOUT a type that is none of strut's own.
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE, { id: "$id" })}-[a:\`${CLAIM_EDGES.ABOUT}\`]->(s)
       WHERE c.namespace IN $claimNs AND ${d.edgeLive("a")} AND ${d.live("s")}
       RETURN ${d.typeOf("s")} AS type, s.name AS name, s.ref_id AS ref_id, a.ref_id AS edge_ref_id`,
      { claimNs, id: claimId },
    );
    out.push(
      ...rows
        .flatMap((r) => {
          const type = typeValue(r["type"]);
          if (!type || !isPackageType(type) || typeof r["name"] !== "string" || !r["name"]) return [];
          return [{ subject: subjectOf("node", nodeSubjectName(type, r["name"])), ref_id: String(r["ref_id"]), edge_ref_id: String(r["edge_ref_id"]) }];
        })
        .sort((a, b) => subjectName(a.subject).localeCompare(subjectName(b.subject))),
    );
    return out;
  }

  /** The ACTIVE claims a check `TESTS` — exactly one, by the writer's
   *  invariant; more only transiently. */
  async claimsTestedBy(checkId: string, opts: { includeSealed?: boolean } = {}): Promise<ClaimRow[]> {
    const d = this.d;
    const claimNs = this.claimNamespaces(opts.includeSealed);
    const rows = await this.graph.query(
      `MATCH ${d.node("k", CHECK_TYPE, { id: "$id" })}-[t:\`${CLAIM_EDGES.TESTS}\`]->${d.node("c", CLAIM_TYPE)}
       WHERE k.namespace IN $claimNs AND c.namespace IN $claimNs AND ${d.edgeLive("t")} AND ${d.live("c")} AND c.belief_valid_to IS NULL
       RETURN ${d.project("c", CLAIM_FIELDS)} AS claim`,
      { claimNs, id: checkId },
    );
    return rows.map((r) => claimRow(r["claim"] as Record<string, unknown>)).sort(byBelief);
  }

  /** The names of every subject of `kind` with an active claim about it, in
   *  one read (the history's snapshot, src/history.ts: one query for the
   *  whole workspace, then `claimsFor` only where there are some). */
  async claimedSubjects(kind: Exclude<SubjectRef["kind"], "node">, opts: { includeSealed?: boolean; cut?: GraphCut } = {}): Promise<string[]> {
    const n = SUBJECT_NODE[kind];
    const d = this.d;
    const cut = cutSql(d.kind, opts.cut);
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE)}-[a:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("s", n.label, { namespace: "$ns" })}
       WHERE c.namespace IN $claimNs AND ${d.edgeLive("a")} AND ${d.live("c")} AND ${d.live("s")} AND c.belief_valid_to IS NULL${cut.node("c")}${cut.edge("a")}
       RETURN DISTINCT s.${n.key} AS name`,
      { ns: this.ns, claimNs: this.claimNamespaces(opts.includeSealed), ...cut.params },
    );
    return rows.map((r) => r["name"]).filter((v): v is string => typeof v === "string" && !!v).sort();
  }

  /** Every active claim about a workflow that names its speaker (`speaker`:
   *  that one's alone), with the workflow — sealed ones with `includeSealed`. What a package's claim sets said, among them, is read
   *  off this (src/trials.ts `claimSets`, src/packages/installed.ts). One
   *  read, whatever the box holds. */
  async workflowClaimsBySpeaker(opts: { speaker?: string; includeSealed?: boolean } = {}): Promise<Array<{ speaker: string; workflow: string; claim: ClaimRow }>> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE)}-[a:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("s", SUBJECT_NODE.workflow.label, { namespace: "$ns" })}
       WHERE c.namespace IN $claimNs AND ${d.edgeLive("a")} AND ${d.live("c")} AND ${d.live("s")} AND c.belief_valid_to IS NULL AND c.speaker_name IS NOT NULL${opts.speaker ? " AND c.speaker_name = $speaker" : ""}
       RETURN s.name AS workflow, ${d.project("c", CLAIM_FIELDS)} AS claim`,
      { ns: this.ns, claimNs: this.claimNamespaces(opts.includeSealed), ...(opts.speaker ? { speaker: opts.speaker } : {}) },
    );
    return rows.flatMap((r) => {
      const claim = claimRow(r["claim"] as Record<string, unknown>);
      const workflow = r["workflow"];
      return typeof workflow === "string" && claim.speaker_name ? [{ speaker: claim.speaker_name, workflow, claim }] : [];
    });
  }

  /** Claims `ABOUT` a subject — active ones unless `includeRetired`; with
   *  a run's `cut`, those made and linked before it. */
  async claimsFor(subject: SubjectRef, opts: { includeRetired?: boolean; includeSealed?: boolean; cut?: GraphCut } = {}): Promise<ClaimRow[]> {
    const n = nodeOf(subject.kind, subjectName(subject));
    const d = this.d;
    const cut = cutSql(d.kind, opts.cut);
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE)}-[a:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("s", n.label, { namespace: "$ns", [n.key]: "$name" })}
       WHERE c.namespace IN $claimNs AND ${d.edgeLive("a")} AND ${d.live("c")} AND ${d.live("s")}${opts.includeRetired ? "" : " AND c.belief_valid_to IS NULL"}${cut.node("c")}${cut.edge("a")}
       RETURN ${d.project("c", CLAIM_FIELDS)} AS claim`,
      { ns: this.ns, claimNs: this.claimNamespaces(opts.includeSealed), name: n.value, ...cut.params },
    );
    return rows.map((r) => claimRow(r["claim"] as Record<string, unknown>)).sort(byBelief);
  }

  /** Checks that `TEST` a claim — active ones unless `includeRetired`. */
  async checksFor(claimId: string, opts: { includeRetired?: boolean; includeSealed?: boolean } = {}): Promise<CheckRow[]> {
    const d = this.d;
    const claimNs = this.claimNamespaces(opts.includeSealed);
    const rows = await this.graph.query(
      `MATCH ${d.node("k", CHECK_TYPE)}-[t:\`${CLAIM_EDGES.TESTS}\`]->${d.node("c", CLAIM_TYPE, { id: "$id" })}
       WHERE k.namespace IN $claimNs AND c.namespace IN $claimNs AND ${d.edgeLive("t")} AND ${d.live("k")}${opts.includeRetired ? "" : " AND k.retired_at IS NULL"}
       RETURN ${d.project("k", CHECK_FIELDS)} AS chk`,
      { claimNs, id: claimId },
    );
    return rows
      .map((r) => checkRow(r["chk"] as Record<string, unknown>))
      .sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  /** The `TestCase`s that `TEST` a claim, first written first (src/trials.ts).
   *  `TestCase` nodes always live in the default namespace (`this.ns`). */
  async testCasesFor(claimId: string, opts: { includeSealed?: boolean } = {}): Promise<TestCaseRow[]> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("t", TESTCASE_TYPE, { namespace: "$ns" })}-[r:\`${CLAIM_EDGES.TESTS}\`]->${d.node("c", CLAIM_TYPE, { id: "$id" })}
       WHERE c.namespace IN $claimNs AND ${d.edgeLive("r")} AND ${d.live("t")}
       RETURN ${d.project("t", TESTCASE_FIELDS)} AS tc, r.ref_id AS edge`,
      { ns: this.ns, claimNs: this.claimNamespaces(opts.includeSealed), id: claimId },
    );
    const out: TestCaseRow[] = [];
    for (const r of rows) {
      const t = compact<Record<string, unknown>>(r["tc"] as Record<string, unknown>);
      const parsed = parseTestCaseFields(t);
      if (!parsed) continue;
      out.push({ ...parsed, edge_ref_id: String(r["edge"]) });
    }
    return out.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  /** Look up `TestCase` nodes in this graph's namespace by id (for compare rollups). */
  async testCasesByIds(ids: readonly string[]): Promise<Map<string, Omit<TestCaseRow, "edge_ref_id">>> {
    const out = new Map<string, Omit<TestCaseRow, "edge_ref_id">>();
    const unique = [...new Set(ids.filter(Boolean))];
    if (!unique.length) return out;
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("t", TESTCASE_TYPE, { namespace: "$ns" })}
       WHERE t.id IN $ids AND ${d.live("t")}
       RETURN ${d.project("t", TESTCASE_FIELDS)} AS tc`,
      { ns: this.ns, ids: unique },
    );
    for (const r of rows) {
      const parsed = parseTestCaseFields(compact<Record<string, unknown>>(r["tc"] as Record<string, unknown>));
      if (parsed) out.set(parsed.id, parsed);
    }
    return out;
  }

  /** Which of these `TestCase`s an open claim tests, a retired one too. Any
   *  other is a HIDDEN task, which sealed claims alone test (src/trials.ts
   *  `TrialView`). */
  async openTestCases(ids: readonly string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("t", TESTCASE_TYPE, { namespace: "$ns" })}-[r:\`${CLAIM_EDGES.TESTS}\`]->${d.node("c", CLAIM_TYPE, { namespace: "$ns" })}
       WHERE t.id IN $ids AND ${d.edgeLive("r")}
       RETURN DISTINCT t.id AS id`,
      { ns: this.ns, ids: [...ids] },
    );
    return new Set(rows.map((r) => String(r["id"])));
  }

  /** The ACTIVE claims a `TestCase` tests, by id: what one replay of it is judged by. */
  async claimsOfTestCase(caseId: string, opts: { includeSealed?: boolean } = {}): Promise<string[]> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("t", TESTCASE_TYPE, { namespace: "$ns", id: "$id" })}-[r:\`${CLAIM_EDGES.TESTS}\`]->${d.node("c", CLAIM_TYPE)}
       WHERE c.namespace IN $claimNs AND ${d.edgeLive("r")} AND ${d.live("c")} AND c.belief_valid_to IS NULL
       RETURN DISTINCT c.id AS id`,
      { ns: this.ns, claimNs: this.claimNamespaces(opts.includeSealed), id: caseId },
    );
    return rows.map((r) => r["id"]).filter((v): v is string => typeof v === "string" && !!v).sort();
  }

  /**
   * Every `Evidence` a claim's live `EVIDENCED_BY` edges reach — planned
   * slots included — with its check, the version it is about, and its
   * source. Pass `subject` to keep only evidence about that subject's
   * versions (asked of the database). Newest first. All of its history:
   * a status and a verify pass read `statusEvidence` instead.
   */
  async evidenceFor(claimId: string, subject?: SubjectRef, opts: { includeSealed?: boolean } = {}): Promise<EvidenceRow[]> {
    const d = this.d;
    const { match, params } = subject
      ? this.scoped(claimId, subject, { includeSealed: opts.includeSealed })
      : {
          match: `MATCH ${d.node("c", CLAIM_TYPE, { id: "$id" })}-[eb:\`${CLAIM_EDGES.EVIDENCED_BY}\`]->${d.node("e", EVIDENCE_TYPE)}
       WHERE c.namespace IN $claimNs AND e.namespace IN $claimNs AND ${d.edgeLive("eb")} AND ${d.live("e")}`,
          params: { claimNs: this.claimNamespaces(opts.includeSealed), id: claimId },
        };
    const out = (await this.evidenceRows(match, params)).map(withoutText).sort(newestFirst);
    return subject ? out.filter((e) => isVersionOf(e.about, subject)) : out;
  }

  /**
   * A claim's evidence about one subject as a MATCH that binds `c`, `eb`
   * and `e` — the conditions `measured` applies, asked of the database. It
   * is ABOUT a version of the subject. With `checks`, it came from one of
   * them or from no check. With `side`, a Concept's came from a work run
   * there (`evidenceOn`): its source (bound as `hs`, `src`) recorded the
   * version read and the branch — none on main — as JSON (`SourceContext`,
   * matched as text), and on a re-made branch the source run started since
   * (run ids are ms start times: the same length, so compared as text).
   * A node's (a package's) binds its source the same way with `side`, for
   * the version it recorded; it has no branch.
   * Every parameter is set, never null (Ladybug types a null as a boolean).
   */
  private scoped(claimId: string, subject: SubjectRef, opts: { checks?: readonly string[]; side?: ClaimScope; includeSealed?: boolean; runs?: true } = {}): { match: string; params: Record<string, unknown> } {
    const d = this.d;
    const n = nodeOf(subject.kind, subjectName(subject));
    const params: Record<string, unknown> = { claimNs: this.claimNamespaces(opts.includeSealed), id: claimId, name: n.value };
    let match = `MATCH ${d.node("c", CLAIM_TYPE, { id: "$id" })}-[eb:\`${CLAIM_EDGES.EVIDENCED_BY}\`]->${d.node("e", EVIDENCE_TYPE)}-[ab:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("v", n.version, { [n.versionKey]: "$name" })}`;
    const where = ["c.namespace IN $claimNs", "e.namespace IN $claimNs", d.edgeLive("eb"), d.live("e"), d.edgeLive("ab")];
    if (opts.checks) {
      where.push(`NOT EXISTS { MATCH ${this.produced} WHERE ${d.edgeLive("pb")}${opts.checks.length ? " AND NOT (k.id IN $checks)" : ""} }`);
      if (opts.checks.length) params["checks"] = [...opts.checks];
    }
    if (subject.kind === "concept" && opts.side) {
      match += `, (e)-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(src)`;
      where.push(d.edgeLive("hs"), `hs.context CONTAINS '"version":'`);
      if (opts.side.branch) {
        where.push("hs.context CONTAINS $branch");
        params["branch"] = `"branch":${JSON.stringify(opts.side.branch)}`;
        if (opts.side.since !== undefined) {
          where.push("src.run_id >= $since");
          params["since"] = String(opts.side.since);
        }
      } else where.push(`NOT (hs.context CONTAINS '"branch":')`);
    } else if (subject.kind === "node" && opts.side) {
      match += `, (e)-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(src)`;
      where.push(d.edgeLive("hs"), `hs.context CONTAINS '"version":'`);
    } else if ((subject.kind === "workflow" || subject.kind === "step") && opts.side && opts.runs) {
      // A workflow's or a step's side in a compare (`runs`): the verdicts of
      // runs on it, as a Concept's are read. A status read needs none of
      // this: `measured` sorts its evidence by side, sourced or not.
      match += `, (e)-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(src)`;
      where.push(d.edgeLive("hs"));
      if (opts.side.branch) {
        where.push("hs.context CONTAINS $branch");
        params["branch"] = `"branch":${JSON.stringify(opts.side.branch)}`;
        if (opts.side.since !== undefined) {
          where.push("src.run_id >= $since");
          params["since"] = String(opts.side.since);
        }
      } else where.push(`NOT (hs.context CONTAINS '"branch":')`);
    }
    return { match: `${match}\n       WHERE ${where.join(" AND ")}`, params };
  }

  /** The pattern of a scoped evidence's check: `pb`, `k`. */
  private get produced(): string {
    return `(e)-[pb:\`${CLAIM_EDGES.PRODUCED_BY}\`]->${this.d.node("k", CHECK_TYPE)}`;
  }

  /** A scoped evidence is about `$active`: the version node's hash, or for a
   *  Concept or a node the version its source recorded (`treeVersion` when
   *  `scope === "tree"` on a Concept). */
  private onVersion(subject: SubjectRef, version: string, scope: ConceptVersionScope = "node"): { cond: string; active: string } {
    const n = nodeOf(subject.kind, subjectName(subject));
    if (n.versionHash) return { cond: `v.\`${n.versionHash}\` = $active`, active: version };
    const key = subject.kind === "concept" && scope === "tree" ? "treeVersion" : "version";
    return { cond: "hs.context CONTAINS $active", active: `${JSON.stringify(key)}:${JSON.stringify(version)}` };
  }

  /**
   * The evidence a claim's status about one subject is computed from, and
   * no more however many passes it has had: `claimStatus` over it is
   * `claimStatus` over the whole history. Every open slot; of the counted
   * evidence (from `checks` or no check, on `side` for a Concept), each
   * stream's newest MEASUREMENT — its newest evidence with the rest of that
   * evidence's source — and each check's newest about `activeVersion`
   * (what `unverified` asks). The database finds each stream's newest
   * second; only the evidence of those seconds and of their sources is read.
   * Newest first.
   */
  async statusEvidence(claimId: string, subject: SubjectRef, opts: { checks: readonly string[]; activeVersion: string | null; side?: ClaimScope; scope?: ConceptVersionScope; includeSealed?: boolean }): Promise<EvidenceRow[]> {
    const d = this.d;
    const { match, params } = this.scoped(claimId, subject, { checks: opts.checks, side: opts.side ?? {}, includeSealed: opts.includeSealed });
    const counted = `${match} AND e.evidence_status = 'collected' AND eb.strength <> 0`;
    const current = opts.activeVersion === null ? null : this.onVersion(subject, opts.activeVersion, opts.scope);
    const newest = `max(e.observed_at) AS t${current ? `, max(CASE WHEN ${current.cond} THEN e.observed_at END) AS ta` : ""}`;
    const heads = { ...params, ...(current ? { active: current.active } : {}) };
    const [checked, unchecked] = await Promise.all([
      opts.checks.length ? this.graph.query(`${counted} MATCH ${this.produced} WHERE ${d.edgeLive("pb")} RETURN k.id AS k, ${newest}`, heads) : [],
      this.graph.query(`${counted} AND NOT EXISTS { MATCH ${this.produced} WHERE ${d.edgeLive("pb")} } RETURN ${newest}`, heads),
    ]);
    const seconds = [...new Set([...checked, ...unchecked].flatMap((r) => [r["t"], r["ta"]]).filter((t): t is number => typeof t === "number"))];
    // Evidence with no `observed_at` (none strut writes) orders by when it
    // was written, which these seconds do not reach: it is always read.
    const at = `(e.observed_at IS NULL${seconds.length ? " OR e.observed_at IN $seconds" : ""})`;
    const sources = seconds.length
      ? await this.graph.query(
          `${counted} AND ${at} MATCH (e)-[hr:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(r) WHERE ${d.edgeLive("hr")} RETURN DISTINCT r.ref_id AS r`,
          { ...params, seconds },
        )
      : [];
    const runs = sources.map((r) => r["r"]).filter((r): r is string => typeof r === "string");
    const sameSource = runs.length ? ` OR EXISTS { MATCH (e)-[hr:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(r) WHERE ${d.edgeLive("hr")} AND r.ref_id IN $runs }` : "";
    const rows = await this.evidenceRows(
      `${match} AND (e.evidence_status = 'planned' OR (e.evidence_status = 'collected' AND eb.strength <> 0 AND (${at}${sameSource})))`,
      { ...params, ...(seconds.length ? { seconds } : {}), ...(runs.length ? { runs } : {}) },
    );
    return rows.map(withoutText).sort(newestFirst);
  }

  /** One-row DB tally of supporting vs refuting collected verdicts on `activeVersion`. */
  private async tallyOnVersion(
    claimId: string,
    subject: SubjectRef,
    opts: { checks: readonly string[]; activeVersion: string | null; side?: ClaimScope; scope?: ConceptVersionScope; includeSealed?: boolean },
  ): Promise<{ supports: number; refutes: number }> {
    if (opts.activeVersion === null) return { supports: 0, refutes: 0 };
    const { match, params } = this.scoped(claimId, subject, { checks: opts.checks, side: opts.side ?? {}, includeSealed: opts.includeSealed });
    const counted = `${match} AND e.evidence_status = 'collected' AND eb.strength <> 0`;
    const current = this.onVersion(subject, opts.activeVersion, opts.scope);
    const rows = await this.graph.query(
      `${counted} AND ${current.cond}
       RETURN count(CASE WHEN eb.strength > 0 THEN 1 END) AS supports, count(CASE WHEN eb.strength < 0 THEN 1 END) AS refutes`,
      { ...params, active: current.active },
    );
    return { supports: Number(rows[0]?.["supports"] ?? 0), refutes: Number(rows[0]?.["refutes"] ?? 0) };
  }

  /** The `evidence_status` of the claim's Evidence about the subject with
   *  this id, or null when there is none: a verify pass's idempotence
   *  (`evidenceId` names what one check observed at one path of one run).
   *  One statement. */
  async evidenceStatus(claimId: string, subject: SubjectRef, id: string, opts: { includeSealed?: boolean } = {}): Promise<string | null> {
    const { match, params } = this.scoped(claimId, subject, { includeSealed: opts.includeSealed });
    const rows = await this.graph.query(`${match} AND e.id = $evidence RETURN e.evidence_status AS s LIMIT 1`, { ...params, evidence: id });
    return rows.length ? String(rows[0]!["s"] ?? "") : null;
  }

  /** How many Evidence one check has written about one version of the
   *  subject, slots included: the number of an explicit re-verify of a
   *  job's turn (`job:<id>#<n>`). One statement. */
  async evidenceCount(claimId: string, subject: SubjectRef, opts: { check: string; version: string; side?: ClaimScope; scope?: ConceptVersionScope; includeSealed?: boolean }): Promise<number> {
    const d = this.d;
    const { match, params } = this.scoped(claimId, subject, { side: opts.side ?? {}, includeSealed: opts.includeSealed });
    const on = this.onVersion(subject, opts.version, opts.scope);
    const rows = await this.graph.query(
      `${match} AND ${on.cond} MATCH ${this.produced} WHERE ${d.edgeLive("pb")} AND k.id = $check RETURN count(DISTINCT e.ref_id) AS n`,
      { ...params, active: on.active, check: opts.check },
    );
    return Number(rows[0]?.["n"] ?? 0);
  }

  /** An open slot of the claim's about the subject (a `planned` Evidence):
   *  the one with this id, or the newest opened on run `runId` — what a
   *  person's word fills (`verifier.addEvidence`). Null: none is open. */
  async openSlotOf(claimId: string, subject: SubjectRef, at: { id: string } | { runId: string }, opts: { includeSealed?: boolean } = {}): Promise<EvidenceRow | null> {
    const d = this.d;
    const { match, params } = this.scoped(claimId, subject, { includeSealed: opts.includeSealed });
    const which = "id" in at ? "e.id = $slot" : `EXISTS { MATCH (e)-[hr:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(r) WHERE ${d.edgeLive("hr")} AND r.run_id = $slot }`;
    const rows = await this.evidenceRows(`${match} AND e.evidence_status = 'planned' AND ${which}`, { ...params, slot: "id" in at ? at.id : at.runId });
    return rows.map(withoutText).sort(newestFirst)[0] ?? null;
  }

  /**
   * Every `Evidence` whose source is a run under one run-store key (a
   * workflow name, or `step:<type>`) — the run view. Keyed by the RUN, not a
   * claim: a run is checked against the workflow's claims AND the claims of
   * every step it executed, and this returns both. Superseded and retired
   * claims keep their evidence, so each row reads the claim text the check
   * actually tested. `limit` counts runs — the newest with evidence —
   * `before` pages past a run id, `runId` narrows to one run, `runIds` to
   * those. Newest run first; within a run, by path.
   */
  async evidenceForRuns(runKey: string, opts: { runId?: string; runIds?: readonly string[]; before?: string; limit?: number; includeSealed?: boolean } = {}): Promise<RunEvidenceRow[]> {
    const d = this.d;
    const limit = Math.max(1, Math.trunc(opts.limit ?? 50));
    const claimNs = this.claimNamespaces(opts.includeSealed);
    // Each filter only when asked: a null parameter in a comparison is typed
    // as a boolean by Ladybug and the comparison then fails on the string.
    const narrow = [opts.runId ? "AND r.run_id = $runId" : "", opts.runIds ? "AND r.run_id IN $runIds" : "", opts.before ? "AND r.run_id < $before" : ""].join(" ");
    const rows = await this.evidenceRows(
      `MATCH ${d.node("r", "StrutRun", { namespace: "$ns", workflow_name: "$key" })}
       WHERE true ${narrow}
         AND EXISTS {
           MATCH ${d.node("c0", CLAIM_TYPE)}-[eb0:\`${CLAIM_EDGES.EVIDENCED_BY}\`]->${d.node("e0", EVIDENCE_TYPE)}-[hs0:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(r)
           WHERE c0.namespace IN $claimNs AND e0.namespace IN $claimNs AND ${d.edgeLive("eb0")} AND ${d.edgeLive("hs0")} AND ${d.live("e0")}
         }
       WITH r ORDER BY r.run_id DESC LIMIT ${limit}
       MATCH ${d.node("c", CLAIM_TYPE)}-[eb:\`${CLAIM_EDGES.EVIDENCED_BY}\`]->${d.node("e", EVIDENCE_TYPE)}-[hr:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(r)
       WHERE c.namespace IN $claimNs AND e.namespace IN $claimNs AND ${d.edgeLive("eb")} AND ${d.edgeLive("hr")} AND ${d.live("e")}`,
      { ns: this.ns, claimNs, key: runKey, ...(opts.runId ? { runId: opts.runId } : {}), ...(opts.runIds ? { runIds: [...opts.runIds] } : {}), ...(opts.before ? { before: opts.before } : {}) },
    );
    const runMs = (e: RunEvidenceRow) => Number(e.source?.run_id) || 0;
    const path = (e: RunEvidenceRow) => e.source?.context?.path ?? "";
    return rows.sort(
      (a, b) => runMs(b) - runMs(a) || path(a).localeCompare(path(b)) || a.claim_id.localeCompare(b.claim_id) || (a.check_id ?? "").localeCompare(b.check_id ?? ""),
    );
  }

  /** The rows behind both evidence reads: `match` binds `c` (the claim),
   *  `eb` (its live `EVIDENCED_BY`) and `e`; three more statements add the
   *  check, the version, and the source over the evidence found (one
   *  statement each, joined here — no `OPTIONAL MATCH`, which a Ladybug
   *  file answers wrongly after a miss). One row per (claim, evidence) — a
   *  check that tests two claims writes one node both reach. */
  private async evidenceRows(match: string, params: Record<string, unknown>): Promise<RunEvidenceRow[]> {
    const d = this.d;
    const rows = await this.graph.query(
      `${match}
       RETURN ${d.project("e", EVIDENCE_FIELDS)} AS ev, c.id AS claim_id, c.claim_text AS claim_text, eb.strength AS strength, eb.ref_id AS edge_ref_id`,
      params,
    );
    const byId = new Map<string, RunEvidenceRow>();
    for (const r of rows) {
      const e = compact<Omit<EvidenceRow, "claim_id">>(r["ev"] as Record<string, unknown>);
      const claimId = r["claim_id"] as string;
      const key = `${claimId}|${e.id}`;
      const row: RunEvidenceRow = byId.get(key) ?? { ...e, claim_id: claimId, claim_text: String(r["claim_text"] ?? "") };
      if (row.strength === undefined && typeof r["strength"] === "number") row.strength = r["strength"] as number;
      if (row.edge_ref_id === undefined && typeof r["edge_ref_id"] === "string") row.edge_ref_id = r["edge_ref_id"] as string;
      byId.set(key, row);
    }
    const out = [...byId.values()];
    const ids = [...new Set(out.map((e) => e.ref_id))];
    if (ids.length === 0) return out;
    // A node both claims reach is two rows: index them by the node, so
    // joining the statements below is linear in the evidence, not quadratic.
    const byRef = new Map<string, RunEvidenceRow[]>();
    for (const row of out) {
      const rows = byRef.get(row.ref_id);
      if (rows) rows.push(row);
      else byRef.set(row.ref_id, [row]);
    }
    const each = (ref: string, fn: (row: RunEvidenceRow) => void) => byRef.get(ref)?.forEach(fn);

    // On Neo4j, `ref_id` is indexed on `:Data_Bank(ref_id)` (not `:Evidence(ref_id)`),
    // so anchoring on `:Data_Bank:Evidence` avoids a full label scan over all Evidence nodes.
    const evNode = d.kind === "neo4j" ? `(e:Data_Bank:\`${EVIDENCE_TYPE}\`)` : d.node("e", EVIDENCE_TYPE);

    const [checks, sources, typedAbout, nodes] = await Promise.all([
      this.graph.query(
        `MATCH ${evNode}-[pb:\`${CLAIM_EDGES.PRODUCED_BY}\`]->${d.node("k", CHECK_TYPE)}
         WHERE e.ref_id IN $ids AND ${d.edgeLive("pb")} RETURN e.ref_id AS e, k.id AS check_id`,
        { ids },
      ),
      this.graph.query(
        `MATCH ${evNode}-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(src)
         WHERE e.ref_id IN $ids AND ${d.edgeLive("hs")}
         RETURN e.ref_id AS e, src.ref_id AS src_ref, ${d.typeOf("src")} AS src_type, src.run_id AS src_run_id, src.workflow_name AS src_run_key,
                hs.context AS hs_context, hs.start_time AS hs_start, hs.end_time AS hs_end, hs.post_url AS hs_url`,
        { ids },
      ),
      Promise.all(
        TYPED_KINDS.map(async (kind) => {
          const n = SUBJECT_NODE[kind];
          const about = await this.graph.query(
            `MATCH ${evNode}-[ab:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("v", n.version)}
             WHERE e.ref_id IN $ids AND ${d.edgeLive("ab")} RETURN e.ref_id AS e, v.\`${n.versionKey}\` AS name${n.versionHash ? `, v.\`${n.versionHash}\` AS hash` : ""}`,
            { ids },
          );
          return { kind, n, about };
        }),
      ),
      this.graph.query(
        `MATCH ${evNode}-[ab:\`${CLAIM_EDGES.ABOUT}\`]->(v)
         WHERE e.ref_id IN $ids AND ${d.edgeLive("ab")} RETURN e.ref_id AS e, ${d.typeOf("v")} AS type, v.name AS name`,
        { ids },
      ),
    ]);

    for (const r of checks) each(String(r["e"]), (row) => (row.check_id ??= typeof r["check_id"] === "string" ? r["check_id"] : undefined));

    for (const r of sources) {
      if (typeof r["src_ref"] !== "string") continue;
      each(String(r["e"]), (row) => {
        row.source ??= compact({
          ref_id: r["src_ref"],
          node_type: typeValue(r["src_type"]),
          run_id: r["src_run_id"],
          run_key: r["src_run_key"],
          context: parseContext(r["hs_context"]),
          start_time: r["hs_start"],
          end_time: r["hs_end"],
          post_url: r["hs_url"],
        });
      });
    }

    // A job's evidence is ABOUT a `StrutRun` (its turn): the version read
    // back is the run id, the name the job the run carries — a run with no
    // job is nobody's version. A Concept's is ABOUT the Concept, and the
    // version is the one its source recorded (read above); none, no version.
    // So is a package's node's, about a type none of strut's (below).
    for (const { kind, n, about } of typedAbout) {
      for (const r of about) {
        if (typeof r["name"] !== "string") continue;
        each(String(r["e"]), (row) => {
          const hash = n.versionHash ? r["hash"] : row.source?.context?.version;
          if (typeof hash === "string" && hash) row.about ??= { kind, name: r["name"] as string, content_hash: hash };
        });
      }
    }
    for (const r of nodes) {
      const type = typeValue(r["type"]);
      if (!type || !isPackageType(type) || typeof r["name"] !== "string" || !r["name"]) continue;
      each(String(r["e"]), (row) => {
        const version = row.source?.context?.version;
        if (typeof version === "string" && version) row.about ??= { kind: "node", name: nodeSubjectName(type, r["name"] as string), content_hash: version };
      });
    }
    return out;
  }

  /** Every active claim on a subject with its active checks, computed status,
   *  and current-version verdict count (`{ passed, judged, low }`) — the rows
   *  the ledger is built from. A Concept's is read on main, or on `branch`:
   *  its Concept there (or subtree when `scope === "tree"`), the evidence of
   *  works run on it since it was made (`claimStatus`). `evidence` is what the
   *  status was read from (`statusEvidence`), slots included. */
  async statusFor(subject: SubjectRef, opts: { branch?: string; includeSealed?: boolean; scope?: ConceptVersionScope } = {}): Promise<SubjectLedgerRow[]> {
    const branch = subject.kind === "concept" ? opts.branch : undefined;
    const scope: ConceptVersionScope = subject.kind === "concept" && opts.scope === "tree" ? "tree" : "node";
    const sealed = opts.includeSealed ? { includeSealed: true } : {};
    const [claims, activeVersion, where] = await Promise.all([
      this.claimsFor(subject, sealed),
      this.activeVersion(subject, branch, { ...sealed, scope }),
      this.scopeOf(branch),
    ]);
    return mapLimit(claims, STATUS_CONCURRENCY, async (claim) => {
      const checks = await this.checksFor(claim.id, sealed);
      const ids = checks.map((k) => k.id);
      const [evidence, tally] = await Promise.all([
        this.statusEvidence(claim.id, subject, { checks: ids, activeVersion, side: where, scope, ...sealed }),
        this.tallyOnVersion(claim.id, subject, { checks: ids, activeVersion, side: where, scope, ...sealed }),
      ]);
      return {
        claim,
        checks,
        status: claimStatus({ claim, checks, subject, evidence, activeVersion, scope, ...where }),
        count: claimCountOf(tally.supports, tally.supports + tally.refutes),
        evidence,
      };
    });
  }

  /** Every active claim on a Concept read on main and on `branch` side by
   *  side (item d's compare): each side's version (or subtree version when
   *  `scope === "tree"`), status, verdicts on its current version, Clopper–Pearson
   *  count, its newest `works` verdicts, and all current-version `TestCase` verdicts. */
  async compareFor(
    subject: Extract<SubjectRef, { kind: "concept" | "workflow" | "step" }>,
    branch: string,
    works: number,
    opts: { includeSealed?: boolean; scope?: ConceptVersionScope; against?: string } = {},
  ): Promise<Array<{ claim: ClaimRow; main: ClaimSide; branch: ClaimSide }>> {
    const sealed = opts.includeSealed ? { includeSealed: true } : {};
    const scope: ConceptVersionScope = opts.scope === "tree" ? "tree" : "node";
    // `main` is the side the branch is read against: main, or `against`, another branch.
    const [claims, onMain, onBranch, where, whereMain] = await Promise.all([
      this.claimsFor(subject, sealed),
      this.activeVersion(subject, opts.against, { ...sealed, scope }),
      this.activeVersion(subject, branch, { ...sealed, scope }),
      this.scopeOf(branch),
      opts.against ? this.scopeOf(opts.against) : Promise.resolve({}),
    ]);
    return mapLimit(claims, STATUS_CONCURRENCY, async (claim) => {
      const checks = await this.checksFor(claim.id, sealed);
      const [main, onIt] = await Promise.all([
        this.sideOf(claim, checks, subject, whereMain, onMain, works, opts.includeSealed, scope),
        this.sideOf(claim, checks, subject, where, onBranch, works, opts.includeSealed, scope),
      ]);
      return { claim, main, branch: onIt };
    });
  }

  /** A claim read on one side of a compare: its status, the verdicts on the
   *  side's current Concept (or subtree) counted by the database, Clopper–Pearson
   *  count, its newest `works` verdicts, and its current-version case verdicts. */
  private async sideOf(
    claim: ClaimRow,
    checks: CheckRow[],
    subject: SubjectRef,
    side: ClaimScope,
    activeVersion: string | null,
    works: number,
    includeSealed?: boolean,
    scope: ConceptVersionScope = "node",
  ): Promise<ClaimSide> {
    const ids = checks.map((k) => k.id);
    const sealed = includeSealed ? { includeSealed: true } : {};
    const { match, params } = this.scoped(claim.id, subject, { checks: ids, side, ...sealed, runs: true });
    const counted = `${match} AND e.evidence_status = 'collected' AND eb.strength <> 0`;
    const current = activeVersion === null ? null : this.onVersion(subject, activeVersion, scope);
    const [evidence, tally, newest, rawCaseVerdicts] = await Promise.all([
      this.statusEvidence(claim.id, subject, { checks: ids, activeVersion, side, scope, ...sealed }),
      current
        ? this.graph.query(
            `${counted} AND ${current.cond}
             RETURN count(CASE WHEN eb.strength > 0 THEN 1 END) AS supports, count(CASE WHEN eb.strength < 0 THEN 1 END) AS refutes`,
            { ...params, active: current.active },
          )
        : [],
      this.evidenceRows(`${counted} WITH c, eb, e ORDER BY coalesce(e.observed_at, 0) DESC LIMIT ${Math.max(1, Math.trunc(works))}`, params),
      current
        ? this.graph.query(
            `${counted} AND ${current.cond} AND hs.context CONTAINS '"case":'
             RETURN src.run_id AS run_id, src.workflow_name AS workflow, hs.context AS context, eb.strength AS strength`,
            { ...params, active: current.active },
          )
        : [],
    ]);
    const supports = Number(tally[0]?.["supports"] ?? 0);
    const refutes = Number(tally[0]?.["refutes"] ?? 0);
    const caseVerdicts: CaseRunVerdict[] = [];
    for (const r of rawCaseVerdicts) {
      const ctx = parseContext(r["context"]);
      const caseId = typeof ctx?.case === "string" && ctx.case ? ctx.case : undefined;
      const runId = typeof r["run_id"] === "string" && r["run_id"] ? (r["run_id"] as string) : undefined;
      const strength = typeof r["strength"] === "number" ? (r["strength"] as number) : 0;
      if (!caseId || !runId || strength === 0) continue;
      const wf = typeof r["workflow"] === "string" && r["workflow"] ? (r["workflow"] as string) : undefined;
      caseVerdicts.push({ caseId, runId, ...(wf ? { workflow: wf } : {}), supports: strength > 0 });
    }
    return {
      version: activeVersion,
      status: claimStatus({ claim, checks, subject, evidence, activeVersion, scope, ...side }),
      supports,
      refutes,
      count: claimCountOf(supports, supports + refutes),
      works: newest.map(withoutText).sort(newestFirst),
      caseVerdicts,
    };
  }

  /** The active `ClaimTemplate` linked via `Claim -[:DERIVED_FROM]-> ClaimTemplate`,
   *  together with its linked `USES_WORKFLOW` collector name (if any).
   *  Uses two separate MATCH queries (never `OPTIONAL MATCH`, per LadybugDB rules). */
  async templateForClaim(claimId: string, opts: { includeSealed?: boolean } = {}): Promise<ClaimTemplateRow | null> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE, { id: "$id" })}-[df:\`${CLAIM_EDGES.DERIVED_FROM}\`]->${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns" })}
       WHERE c.namespace IN $claimNs AND ${d.live("c")} AND ${d.edgeLive("df")} AND ${d.live("t")} AND t.retired_at IS NULL
       RETURN ${d.project("t", CLAIM_TEMPLATE_FIELDS)} AS tpl LIMIT 1`,
      { id: claimId, ns: this.ns, claimNs: this.claimNamespaces(opts.includeSealed) },
    );
    const raw = rows[0]?.["tpl"] as Record<string, unknown> | undefined;
    if (!raw) return null;
    const tpl = templateRow(raw);
    const wfRows = await this.graph.query(
      `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { ref_id: "$ref" })}-[uw:\`${CLAIM_EDGES.USES_WORKFLOW}\`]->${d.node("w", "StrutWorkflow", { namespace: "$ns" })}
       WHERE ${d.live("t")} AND ${d.edgeLive("uw")} AND ${d.live("w")}
       RETURN w.name AS workflow LIMIT 1`,
      { ref: tpl.ref_id, ns: this.ns },
    );
    const wf = wfRows[0]?.["workflow"];
    if (typeof wf === "string" && wf) tpl.workflow = wf;
    return tpl;
  }

  /** Read one `ClaimTemplate` by id (active by default), with its linked
   *  `USES_WORKFLOW` collector workflow name (if any). Never reads sealed. */
  async getTemplate(id: string, opts: { includeRetired?: boolean } = {}): Promise<ClaimTemplateRow | null> {
    if (isSealedNamespace(this.ns)) return null;
    const d = this.d;
    const retiredFilter = opts.includeRetired ? "" : " AND t.retired_at IS NULL";
    const rows = await this.graph.query(
      `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { id: "$id", namespace: "$ns" })}
       WHERE ${d.live("t")}${retiredFilter}
       RETURN ${d.project("t", CLAIM_TEMPLATE_FIELDS)} AS tpl LIMIT 1`,
      { id, ns: this.ns },
    );
    const raw = rows[0]?.["tpl"] as Record<string, unknown> | undefined;
    if (!raw) return null;
    const tpl = templateRow(raw);
    const wfRows = await this.graph.query(
      `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { ref_id: "$ref" })}-[uw:\`${CLAIM_EDGES.USES_WORKFLOW}\`]->${d.node("w", "StrutWorkflow", { namespace: "$ns" })}
       WHERE ${d.live("t")} AND ${d.edgeLive("uw")} AND ${d.live("w")}
       RETURN w.name AS workflow LIMIT 1`,
      { ref: tpl.ref_id, ns: this.ns },
    );
    const wf = wfRows[0]?.["workflow"];
    if (typeof wf === "string" && wf) tpl.workflow = wf;
    return tpl;
  }

  /** List `ClaimTemplate` nodes in this reader's namespace (never sealed),
   *  with each template's linked `USES_WORKFLOW` collector workflow name. */
  async listTemplates(
    opts: { claimType?: string; tinkerEnabled?: boolean; includeRetired?: boolean } = {},
  ): Promise<ClaimTemplateRow[]> {
    if (isSealedNamespace(this.ns)) return [];
    const d = this.d;
    const filters = [d.live("t")];
    const params: Record<string, unknown> = { ns: this.ns };
    if (!opts.includeRetired) filters.push("t.retired_at IS NULL");
    if (opts.claimType) {
      filters.push("t.claim_type = $claimType");
      params["claimType"] = opts.claimType;
    }
    if (opts.tinkerEnabled !== undefined) {
      filters.push("t.tinker_enabled = $tinkerEnabled");
      params["tinkerEnabled"] = opts.tinkerEnabled;
    }
    const rows = await this.graph.query(
      `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns" })}
       WHERE ${filters.join(" AND ")}
       RETURN ${d.project("t", CLAIM_TEMPLATE_FIELDS)} AS tpl`,
      params,
    );
    const templates = rows
      .map((r) => r["tpl"] as Record<string, unknown> | undefined)
      .filter((r): r is Record<string, unknown> => !!r)
      .map(templateRow);
    if (templates.length === 0) return [];
    const wfRows = await this.graph.query(
      `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns" })}-[uw:\`${CLAIM_EDGES.USES_WORKFLOW}\`]->${d.node("w", "StrutWorkflow", { namespace: "$ns" })}
       WHERE ${d.live("t")} AND ${d.edgeLive("uw")} AND ${d.live("w")}
       RETURN t.ref_id AS ref_id, w.name AS workflow`,
      { ns: this.ns },
    );
    const wfByRef = new Map<string, string>();
    for (const r of wfRows) {
      const ref = typeof r["ref_id"] === "string" ? r["ref_id"] : "";
      const wf = typeof r["workflow"] === "string" ? r["workflow"] : "";
      if (ref && wf && !wfByRef.has(ref)) wfByRef.set(ref, wf);
    }
    for (const tpl of templates) {
      const wf = wfByRef.get(tpl.ref_id);
      if (wf) tpl.workflow = wf;
    }
    return templates.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Active, strictly non-sealed `Claim` nodes derived from a `ClaimTemplate`
   *  (`Claim -[:DERIVED_FROM]-> ClaimTemplate`). Sealed claims are always excluded. */
  async claimsForTemplate(templateId: string, opts: { includeRetired?: boolean } = {}): Promise<ClaimRow[]> {
    if (isSealedNamespace(this.ns)) return [];
    const d = this.d;
    const activeFilter = opts.includeRetired ? "" : " AND c.belief_valid_to IS NULL";
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE, { namespace: "$ns" })}-[df:\`${CLAIM_EDGES.DERIVED_FROM}\`]->${d.node("t", CLAIM_TEMPLATE_TYPE, { id: "$id", namespace: "$ns" })}
       WHERE ${d.live("c")}${activeFilter} AND ${d.edgeLive("df")} AND ${d.live("t")}
       RETURN ${d.project("c", CLAIM_FIELDS)} AS claim`,
      { id: templateId, ns: this.ns },
    );
    return rows
      .map((r) => r["claim"] as Record<string, unknown> | undefined)
      .filter((r): r is Record<string, unknown> => !!r)
      .map(claimRow)
      .filter((c) => !c.sealed);
  }

  /** Resolve the active `ClaimTemplate` governing `workflowName`, checking
   *  direct `ClaimTemplate -[:USES_WORKFLOW]-> StrutWorkflow` links first and
   *  falling back to templates of active non-sealed Claims about that workflow. */
  async templateForWorkflow(workflowName: string): Promise<ClaimTemplateRow | null> {
    if (isSealedNamespace(this.ns) || !workflowName.trim()) return null;
    const d = this.d;
    const direct = await this.graph.query(
      `MATCH ${d.node("t", CLAIM_TEMPLATE_TYPE, { namespace: "$ns" })}-[uw:\`${CLAIM_EDGES.USES_WORKFLOW}\`]->${d.node("w", "StrutWorkflow", { name: "$wf", namespace: "$ns" })}
       WHERE ${d.live("t")} AND t.retired_at IS NULL AND ${d.edgeLive("uw")} AND ${d.live("w")}
       RETURN ${d.project("t", CLAIM_TEMPLATE_FIELDS)} AS tpl LIMIT 1`,
      { wf: workflowName, ns: this.ns },
    );
    const directRaw = direct[0]?.["tpl"] as Record<string, unknown> | undefined;
    if (directRaw) {
      const tpl = templateRow(directRaw);
      tpl.workflow = workflowName;
      return tpl;
    }
    const viaClaims = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE, { namespace: "$ns" })}-[ab:\`${CLAIM_EDGES.ABOUT}\`]->${d.node("w", "StrutWorkflow", { name: "$wf", namespace: "$ns" })}
       WHERE ${d.live("c")} AND c.belief_valid_to IS NULL AND ${d.edgeLive("ab")} AND ${d.live("w")}
       RETURN c.id AS claim_id LIMIT 10`,
      { wf: workflowName, ns: this.ns },
    );
    for (const row of viaClaims) {
      const cid = typeof row["claim_id"] === "string" ? row["claim_id"] : "";
      if (!cid) continue;
      const tpl = await this.templateForClaim(cid, { includeSealed: false });
      if (tpl) return tpl;
    }
    return null;
  }

  /** Total recorded `collection_cost_usd` across all live collected `Evidence`
   *  nodes for a claim (`Claim -[:EVIDENCED_BY]-> Evidence`). Used by the
   *  pre-run impact cost gate (`evaluateImpactGate`). */
  async claimEvidenceSpend(claimId: string, opts: { includeSealed?: boolean } = {}): Promise<number> {
    const d = this.d;
    const rows = await this.graph.query(
      `MATCH ${d.node("c", CLAIM_TYPE, { id: "$id" })}-[eb:\`${CLAIM_EDGES.EVIDENCED_BY}\`]->${d.node("e", EVIDENCE_TYPE)}
       WHERE c.namespace IN $claimNs AND e.namespace IN $claimNs AND ${d.live("c")} AND ${d.edgeLive("eb")} AND ${d.live("e")}
         AND e.evidence_status = 'collected' AND e.collection_cost_usd IS NOT NULL
       RETURN sum(e.collection_cost_usd) AS total`,
      { id: claimId, claimNs: this.claimNamespaces(opts.includeSealed) },
    );
    const total = Number(rows[0]?.["total"] ?? 0);
    return Number.isFinite(total) && total > 0 ? total : 0;
  }

  /** Planned delayed-stage `Evidence` nodes whose `observed_at <= nowSec` and
   *  whose `Claim` is still active (`belief_valid_to IS NULL`). Ordered oldest
   *  due first. */
  async dueDelayedEvidence(nowSec: number, opts: { limit?: number; includeSealed?: boolean } = {}): Promise<DueDelayedEvidenceRow[]> {
    const d = this.d;
    const limit = Math.max(1, Math.trunc(opts.limit ?? 50));
    const claimNs = this.claimNamespaces(opts.includeSealed);
    const rows = await this.evidenceRows(
      `MATCH ${d.node("c", CLAIM_TYPE)}-[eb:\`${CLAIM_EDGES.EVIDENCED_BY}\`]->${d.node("e", EVIDENCE_TYPE)}-[hs:\`${CLAIM_EDGES.HAS_SOURCE}\`]->(src)
       WHERE c.namespace IN $claimNs AND e.namespace IN $claimNs
         AND ${d.live("c")} AND c.belief_valid_to IS NULL
         AND ${d.edgeLive("eb")} AND ${d.live("e")} AND ${d.edgeLive("hs")}
         AND e.evidence_status = 'planned'
         AND e.observed_at IS NOT NULL AND e.observed_at <= $nowSec
         AND hs.context CONTAINS '"delayedStage":'
       WITH c, eb, e ORDER BY e.observed_at ASC LIMIT ${limit}`,
      { claimNs, nowSec },
    );
    if (rows.length === 0) return [];
    const claimIds = [...new Set(rows.map((r) => r.claim_id))];
    const checkIds = [...new Set(rows.map((r) => r.check_id).filter((id): id is string => typeof id === "string" && !!id))];
    const [claimList, checkList] = await Promise.all([
      Promise.all(claimIds.map((id) => this.getClaim(id, { includeSealed: opts.includeSealed }))),
      Promise.all(checkIds.map((id) => this.getCheck(id, { includeSealed: opts.includeSealed }))),
    ]);
    const claimsById = new Map<string, ClaimRow>();
    for (const c of claimList) if (c && c.belief_valid_to === undefined) claimsById.set(c.id, c);
    const checksById = new Map<string, CheckRow>();
    for (const k of checkList) if (k && k.retired_at === undefined) checksById.set(k.id, k);

    const out: DueDelayedEvidenceRow[] = [];
    for (const r of rows) {
      const claim = claimsById.get(r.claim_id);
      if (!claim) continue;
      if (!r.source?.context?.delayedStage) continue;
      const check = r.check_id ? (checksById.get(r.check_id) ?? null) : null;
      out.push({ evidence: withoutText(r), claim, check });
    }
    return out;
  }
}

function templateRow(row: Record<string, unknown>): ClaimTemplateRow {
  const raw = compact<Record<string, unknown>>(row);
  let stages: CollectionStage[] = [];
  try {
    stages = parseCollectionStages(raw["collection_stages"] as string | readonly unknown[] | undefined);
  } catch {
    stages = [];
  }
  let subjectKinds: string[] | undefined;
  if (typeof raw["subject_kinds"] === "string" && raw["subject_kinds"]) {
    try {
      const parsed: unknown = JSON.parse(raw["subject_kinds"]);
      if (Array.isArray(parsed)) subjectKinds = parsed.filter((x): x is string => typeof x === "string");
    } catch {
      // Ignore malformed JSON.
    }
  } else if (Array.isArray(raw["subject_kinds"])) {
    subjectKinds = raw["subject_kinds"].filter((x): x is string => typeof x === "string");
  }
  return {
    ref_id: String(raw["ref_id"] ?? ""),
    id: String(raw["id"] ?? ""),
    name: String(raw["name"] ?? ""),
    ...(typeof raw["description"] === "string" ? { description: raw["description"] } : {}),
    claim_type: String(raw["claim_type"] ?? ""),
    ...(subjectKinds ? { subject_kinds: subjectKinds } : {}),
    ...(typeof raw["default_impact_tier"] === "string" ? { default_impact_tier: raw["default_impact_tier"] } : {}),
    ...(typeof raw["budget_ratio"] === "number" ? { budget_ratio: raw["budget_ratio"] } : {}),
    collection_stages: stages,
    ...(typeof raw["tinker_enabled"] === "boolean" ? { tinker_enabled: raw["tinker_enabled"] } : {}),
    ...(typeof raw["tinker_model_id"] === "string" ? { tinker_model_id: raw["tinker_model_id"] } : {}),
    ...(typeof raw["publisher"] === "string" ? { publisher: raw["publisher"] } : {}),
    ...(typeof raw["retired_at"] === "number" ? { retired_at: raw["retired_at"] } : {}),
  };
}

function parseTestCaseFields(t: Record<string, unknown>): Omit<TestCaseRow, "edge_ref_id"> | null {
  let input: unknown;
  try {
    input = JSON.parse(String(t["case_input"] ?? ""));
  } catch {
    return null;
  }
  if (typeof t["case_workflow"] !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return null;
  let params: Record<string, unknown> | undefined;
  if (typeof t["case_params"] === "string" && t["case_params"]) {
    try {
      const parsed: unknown = JSON.parse(t["case_params"]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length > 0) {
        params = parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed legacy params.
    }
  }
  const name = typeof t["name"] === "string" && t["name"].trim() ? (t["name"] as string) : undefined;
  const cut = typeof t["case_cut"] === "string" && t["case_cut"] ? t["case_cut"] : undefined;
  const namesIn = (json: unknown): string[] | undefined => {
    if (typeof json !== "string" || !json) return undefined;
    try {
      const parsed: unknown = JSON.parse(json);
      return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string" && !!p) : undefined;
    } catch {
      return undefined; // A list that does not read is no list: the case always runs.
    }
  };
  const pages = namesIn(t["case_pages"]);
  const read = namesIn(t["case_read"]);
  const start = startIn(t["case_start"]);
  const person = personIn(t["case_person"]);
  return {
    ref_id: String(t["ref_id"]),
    id: String(t["id"]),
    ...(name ? { name } : {}),
    workflow: t["case_workflow"],
    input: input as Record<string, unknown>,
    ...(params ? { params } : {}),
    ...(cut ? { cut } : {}),
    ...(pages ? { pages } : {}),
    ...(read ? { read } : {}),
    ...(start ? { start } : {}),
    ...(person ? { person } : {}),
    created_at: typeof t["created_at"] === "number" ? (t["created_at"] as number) : 0,
  };
}

/** What a fresh case's strut holds (`Case.start`): its packages, and the
 *  web and secrets its runs see (src/case-web.ts). */
export interface StartRow {
  packages: string[];
  web?: WebFixture[];
  secrets?: Record<string, string>;
  graph?: GraphSeed;
}

/** Who a fresh case's work is for (`Case.person`): what they know, which
 *  a stand-in answers from, and their own secrets. */
export interface PersonRow {
  knows?: string;
  turns?: number;
  secrets?: Record<string, string>;
  approves?: boolean | string[];
}

/** A case's `case_start`, read: what its fresh strut holds; undefined when
 *  it has none or it does not read (that case then runs here). A web or
 *  secrets that do not read are left out. */
function startIn(json: unknown): StartRow | undefined {
  if (typeof json !== "string" || !json) return undefined;
  try {
    const v = JSON.parse(json) as { packages?: unknown; web?: unknown; secrets?: unknown; graph?: unknown } | null;
    if (!v || typeof v !== "object") return undefined;
    const web = z.array(webFixtureSchema).safeParse(v.web);
    const secrets = z.record(z.string(), z.string()).safeParse(v.secrets);
    const graph = graphSeedSchema.safeParse(v.graph);
    return {
      packages: Array.isArray(v.packages) ? v.packages.filter((p): p is string => typeof p === "string" && !!p) : [],
      ...(v.web !== undefined && web.success ? { web: web.data } : {}),
      ...(v.secrets !== undefined && secrets.success ? { secrets: secrets.data } : {}),
      ...(v.graph !== undefined && graph.success ? { graph: graph.data } : {}),
    };
  } catch {
    return undefined;
  }
}

/** A case's `case_person`, read: who its work is for; undefined when it
 *  has none or it does not read (that case then runs as no one, with no one
 *  answering). */
function personIn(json: unknown): PersonRow | undefined {
  if (typeof json !== "string" || !json) return undefined;
  try {
    const v = JSON.parse(json) as { knows?: unknown; turns?: unknown; secrets?: unknown; approves?: unknown } | null;
    if (!v || typeof v !== "object") return undefined;
    const knows = typeof v.knows === "string" && v.knows ? v.knows : undefined;
    const secrets = z.record(z.string(), z.string()).safeParse(v.secrets);
    const approves = z.union([z.boolean(), z.array(z.string().min(1)).min(1)]).safeParse(v.approves);
    if (!knows && !secrets.success && !approves.success) return undefined;
    return {
      ...(knows ? { knows } : {}),
      ...(typeof v.turns === "number" && Number.isInteger(v.turns) ? { turns: v.turns } : {}),
      ...(v.secrets !== undefined && secrets.success ? { secrets: secrets.data } : {}),
      ...(v.approves !== undefined && approves.success ? { approves: approves.data } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Claims `statusFor` and `compareFor` read at once: each is about a dozen statements, and a
 *  subject with dozens of claims would otherwise send them all together. */
const STATUS_CONCURRENCY = 4;

const withoutText = ({ claim_text: _, ...e }: RunEvidenceRow): EvidenceRow => e;

/** `Promise.all(items.map(fn))` with at most `limit` in flight, in order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Claims in belief order, then by id. */
const byBelief = (a: ClaimRow, b: ClaimRow) => (a.belief_valid_from ?? 0) - (b.belief_valid_from ?? 0) || a.id.localeCompare(b.id);

/**
 * The gate (plans/claims.md, Design): claims hang off the subjects' graph
 * nodes (`StrutStep` / `StrutWorkflow` / `StrutJob` / `Concept`), so the layer exists
 * only when the WORKSPACE keeps them in a graph. On a filesystem or
 * in-memory workspace this is null — no claim tool is offered and the
 * verify pass is a no-op.
 */
export function claimsReaderFor(workspace: { graph?: GraphBackend }, deps: ClaimsReaderDeps = {}): ClaimsReader | null {
  return workspace.graph ? new ClaimsReader(workspace.graph, deps) : null;
}
