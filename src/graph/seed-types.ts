/**
 * The types strut's own code writes beside its Strut bookkeeping, seeded on
 * BOTH engines (plans/ontology.md): the truth layer — `Claim`, `Check`,
 * `Evidence` (plans/claims.md) — and `Concept`, the pages the builder, the
 * job agent and the orchestrator read (`context/concept`), with the edge
 * rules between them and the Strut types.
 *
 * Their names and key specs came from jarvis's library, so the graphs
 * strut once shared with jarvis keep their ids and keys; they declare
 * exactly the attributes strut writes and reads (`claims.ts`'s field lists, `concept-seed.ts`), and `Person`, whom
 * the projector links to the runs they launch, and `Plan` / `PlanStep`, a
 * job's plan and its items (plans/plan-nodes.md), `Usage`, a line per app or
 * workflow per day (src/usage.ts), and `Error`, what went wrong (errors.ts).
 * Beside them, dictation's
 * vocabulary (`VOCABULARY_TYPES`: `Lingo`, `Mishearing`), strut's own names.
 * And the types where different writers meet, so every graph defines them
 * once: `Content` with its kinds of media, `Account` and `Topic`. A type for one
 * platform (a YouTube video, an X post) is not one of them: only that
 * platform's workflow writes it, so a package carries it.
 * Every other type is created at runtime (`graph/create-schema`, an app's
 * `data.graph`, a package).
 *
 *   - A Ladybug file seeds them at open with the rest of its ontology
 *     (`ladybug/registry.ts`), adding its own types on top (the record
 *     types).
 *   - Neo4j seeds each one at boot ONLY WHEN IT IS MISSING
 *     (`schema-seed.ts`), through `createNodeSchema`, the call an agent
 *     makes; a row it holds is extended add-only, unless it is keyed
 *     another way (a box's own `Person`). A vocabulary type the graph holds
 *     already is extended only when it is dictation's (`notDictations`),
 *     and otherwise left as it is.
 *
 * Pure: no engine.
 */
import {
  CHECK_EXTENSION_ATTRIBUTES,
  CLAIM_EXTENSION_ATTRIBUTES,
  CLAIM_TEMPLATE_ATTRIBUTES,
  CLAIM_TEMPLATE_DOMAIN,
  CLAIM_TEMPLATE_INDEX,
  CLAIM_TEMPLATE_KEY_SPEC,
  CLAIM_TEMPLATE_REUSED_EDGES,
  CLAIM_TEMPLATE_TYPE,
  EVIDENCE_EXTENSION_ATTRIBUTES,
} from "../claim-templates.js";
import { CHECK_TYPE, CLAIM_TYPE, EVIDENCE_TYPE, TESTCASE_TYPE } from "./claims.js";
import type { NodeSchema } from "./schema-resolver.js";
import type { AttrType } from "./strut-schemas.js";

export { CLAIM_TEMPLATE_TYPE };
export const CONCEPT_TYPE = "Concept";
/** A diagnosed root cause and its controllable fix lever. */
export const CAUSE_TYPE = "Cause";
/** A person; the user is the one Person marked `is_owner` (no `Self` type). */
export const PERSON_TYPE = "Person";
/** A plan a job keeps in its `plan.md` (plans/plan-nodes.md), and one of its
 *  items. Written by the projector from the file's items block (plans.ts). */
export const PLAN_TYPE = "Plan";
export const PLAN_STEP_TYPE = "PlanStep";
/** One app's or workflow's use on one UTC day (src/usage.ts). */
export const USAGE_TYPE = "Usage";
/** One distinct error of a workflow, an app's page or a pull request's
 *  checks (errors.ts). */
export const ERROR_TYPE = "Error";
/** External reference material (videos, articles, posts, pages, text, images). */
export const CONTENT_TYPE = "Content";
export const VIDEO_TYPE = "Video";
export const ARTICLE_TYPE = "Article";
export const SOCIAL_MEDIA_POST_TYPE = "SocialMediaPost";
export const WEB_PAGE_TYPE = "WebPage";
export const TEXT_CONTENT_TYPE = "TextContent";
export const IMAGE_TYPE = "Image";
/** An account or handle on an external platform, linked to Content and Person. */
export const ACCOUNT_TYPE = "Account";
/** A subject or theme of discussion, study, or interest. */
export const TOPIC_TYPE = "Topic";

const CONTENT_INDEX = ["name", "description", "text", "url", "author_handle"];
const ACCOUNT_INDEX = ["name", "handle", "platform", "description"];

/** A seed type under `Thing` (or `rules.parent`), as the resolver reports one. */
export const seedType = (
  type: string,
  key_spec: string,
  index: string[],
  title_key: string,
  description_key: string,
  attributes: Record<string, AttrType>,
  rules: Pick<NodeSchema, "parent" | "role" | "identifiers" | "type_description" | "untyped_search" | "erase_on_delete"> & { embed?: boolean } = {},
): NodeSchema => ({
  type,
  parent: "Thing",
  key_spec,
  index,
  vector_index: [],
  embed: true,
  attributes,
  title_key,
  description_key,
  domainLabels: [],
  isStrut: false,
  ...rules,
});

/** Claim, Check, Evidence, TestCase, Cause, ClaimTemplate, Concept, Person, Plan, PlanStep, Usage, Error. */
export const SEED_TYPES: readonly NodeSchema[] = [
  seedType(CLAIM_TYPE, "claim-id", ["name", "claim_text", "speaker_name"], "name", "claim_text", {
    id: "string",
    name: "?string",
    claim_text: "string",
    speaker_name: "?string",
    belief_valid_from: "?datetime",
    belief_valid_to: "?datetime",
    ...CLAIM_EXTENSION_ATTRIBUTES,
  }, { role: "claim" }),
  seedType(CHECK_TYPE, "check-id", ["name", "description"], "name", "description", {
    id: "string",
    name: "?string",
    description: "?string",
    step_type: "?string",
    step_config: "?string",
    run_when: "?string",
    policy: "?string",
    freshness_days: "?int",
    sample_rate: "?float",
    publisher: "?string",
    // When it was written is the core `created_at` (claims.ts reads it).
    retired_at: "?datetime",
    ...CHECK_EXTENSION_ATTRIBUTES,
  }),
  seedType(EVIDENCE_TYPE, "evidence-id", ["name", "description", "content"], "name", "description", {
    id: "string",
    name: "?string",
    description: "?string",
    content: "?string",
    evidence_mode: "?string",
    evidence_status: "?string",
    observed_at: "?datetime",
    ...EVIDENCE_EXTENSION_ATTRIBUTES,
  }),
  // One input to a workflow, shared by the claims it `TESTS` (src/trials.ts):
  // its id is a hash of the workflow, input, and optional params; its name the line the Knowledge app shows.
  // Never embedded: a case is found from its claims, never by search.
  { ...seedType(TESTCASE_TYPE, "testcase-id", ["name"], "name", "name", {
    id: "string",
    name: "?string",
    case_workflow: "string",
    /** The workflow's input, as JSON. */
    case_input: "string",
    /** Optional workflow `params` overrides, as canonical JSON. */
    case_params: "?string",
    /** A past job's case: when that job was asked, ISO (src/job-case.ts). */
    case_cut: "?string",
    /** The pages the case read (its past job's, its runs'), as a JSON list of names. */
    case_pages: "?string",
    /** With a `case_cut`: the pages that job's own turn read (`Case.read`), as JSON. */
    case_read: "?string",
    /** What the fresh strut the case runs in holds (`Case.start`), as JSON. */
    case_start: "?string",
    /** Who the work is for, a stand-in answering its turns (`Case.person`), as JSON. */
    case_person: "?string",
  }), embed: false },
  seedType(CAUSE_TYPE, "cause-identity_key", ["name", "description", "mechanism"], "name", "description", {
    /** Deduplication key: recurring failures with the same root cause merge on this key. */
    identity_key: "string",
    name: "string",
    description: "?string",
    /** Narrative explanation of how the root cause produces the failure. */
    mechanism: "?string",
    /** Controllable fix lever: concept | prompt | tool | workflow | model. */
    root_kind: "?string",
    /** Diagnosis category: correction, inefficiency, concept_issue, prompt_gap, reasoning_error, missing_context, format_violation, tool_gap, workflow_bug, model_choice. */
    cause_type: "?string",
    /** Controllable target artifact identifier (e.g. Concept name, workflow/step/app name). */
    target_ref: "?string",
    /** Diagnosis run ID that first created this Cause node (supports run-level audit and revert). */
    diagnosis_run_id: "?string",
  }, {
    type_description: "A diagnosed root cause with its mechanism and controllable fix lever (concept, prompt, tool, workflow, or model).",
  }),
  seedType(
    CLAIM_TEMPLATE_TYPE,
    CLAIM_TEMPLATE_KEY_SPEC,
    [...CLAIM_TEMPLATE_INDEX],
    "name",
    "description",
    { ...CLAIM_TEMPLATE_ATTRIBUTES },
    {
      type_description: "A reusable Epistemic claim template classifying claims by category, default impact budget, staged evidence collection, and linked collector workflows.",
    },
  ),
  seedType(CONCEPT_TYPE, "concept-name", ["name", "description", "docs"], "name", "description", {
    name: "string",
    description: "?string",
    docs: "?string",
    id: "?string",
    repo: "?string",
    file: "?string",
    pr_numbers: "?string",
    commit_shas: "?string",
    // The source stamp a seeded page carries (src/concept-seed.ts): whose
    // file it came from, and which version of it.
    unique_source_id: "?string",
    // Its other names, for `resolve` (`resolve.ts`): `aliases` is the
    // Schema rows' column.
    alt_names: "?list",
    // A read step whose items show under the page (`context/recent`,
    // plans/recent-work.md §2): a page under `Recent Work` names one.
    step: "?string",
    // The node types a kind of source is made of (`dream/changes`,
    // plans/organization-memory.md §5): a page under `Dream` names them.
    types: "?list",
  }, { role: "concept" }),
  // Anyone: someone memory knows of, or someone who signs in here. Two
  // people may share a name, so a Person is keyed by its ref_id and found by
  // its email or its `actor`: the id this strut knows them by when they
  // sign in (src/people.ts), whose runs the projector links to it
  // (`LAUNCHED`). The user is the Person whose `is_owner` is true.
  seedType(PERSON_TYPE, "ref_id", ["name", "description", "email"], "name", "description", {
    name: "string",
    description: "?string",
    email: "?string",
    actor: "?string",
    is_owner: "?boolean",
    alt_names: "?list",
  }, { role: "entity", identifiers: ["email", "actor"] }),
  // A plan: one per job whose `plan.md` has an items block (plans.ts). Keyed
  // by the job id as hex (`plan_key`), so two job ids never share one. Its
  // summary is the file's text below the block, capped: what search reads.
  seedType(PLAN_TYPE, "plan-plan_key", ["title", "summary"], "title", "summary", {
    plan_key: "string",
    job_id: "string",
    title: "string",
    summary: "?string",
    /** The file, relative to the job's directory: `/jobs/<job_id>/files/<path>`. */
    path: "?string",
  }),
  // One item of a plan, keyed within it by the item's id. Its state is
  // planned, later (what the plan leaves out), done or dropped, as the plan
  // says; "started" is an item with an `IN_JOB` edge.
  seedType(PLAN_STEP_TYPE, "planstep-plan_key-item_id", ["title", "summary"], "title", "summary", {
    plan_key: "string",
    item_id: "string",
    /** The plan's job. */
    job_id: "string",
    title: "string",
    summary: "?string",
    state: "string",
    position: "?int",
  }),
  // One app's, or one workflow's, use on one UTC day, `ABOUT` it, written
  // again as the day grows (src/usage.ts). A workflow's has no page's counts.
  // The names are their own (`people_count`, not `people`): a Ladybug file
  // holds one column type per name, and an app may declare the plain ones.
  // Read off its subject, never found by an untyped search, nor among a node's
  // neighbors unless asked for by type; erased at 90 days. No role: it is
  // strut's own record, so home sync does not take it for a person's memory.
  // Nothing an app earned: any member may read a line.
  seedType(USAGE_TYPE, "usage-usage_key-usage_day", ["name"], "name", "name", {
    /** The subject as hex, so two never share a key. */
    usage_key: "string",
    /** The UTC day, `YYYY-MM-DD`. */
    usage_day: "string",
    /** `<app or workflow> <day>`. */
    name: "string",
    /** `app:<name>` or `workflow:<name>`, as the ledger names a workflow. */
    usage_subject: "string",
    /** An app's: its pages' calls. A workflow's: its runs. */
    call_count: "?int",
    failed_count: "?int",
    /** Minutes with at least one call. */
    minutes_used: "?int",
    /** Members who opened it or did something in it. A visitor is counted, never named. */
    people_count: "?int",
    /** Times its page was served, to members and to visitors: loads, not people. */
    open_count: "?int",
    visitor_open_count: "?int",
    /** Different visits that launched a run. */
    visit_count: "?int",
    /** Crashes its page reported, members' and visitors'. */
    crash_count: "?int",
    visitor_crash_count: "?int",
    /** Its runs that ended that day, and what their models cost; then both
     *  by who launched them, JSON: `{"app":2,"person":3,"public":9}` (and
     *  `peer`, `schedule`, `other`), the ones at zero left out. */
    run_count: "?int",
    cost_usd: "?float",
    runs_by_json: "?string",
    cost_by_json: "?string",
  }, {
    embed: false,
    untyped_search: false,
    erase_on_delete: true,
    type_description: "How much one app or one workflow was used on one UTC day: calls, people, opens, runs by who launched them, cost",
  }),
  // One DISTINCT error, never one per occurrence: the same place and the
  // same first line once numbers, ids, paths and quoted values are out of it
  // (errors.ts `stripMessage`). `ABOUT` where it happened; `CAUSED` and
  // `FIXED` point at it. Most names are its own: a Ladybug file holds one
  // column type per name, and an app may declare the plain ones.
  seedType(ERROR_TYPE, "error-error_key", ["error_message", "error_place"], "title", "error_message", {
    /** A hash of its place and its stripped message. */
    error_key: "string",
    title: "string",
    /** `run`, `page` (an app's page crashed) or `check` (a pull request's). */
    error_kind: "string",
    /** `workflow:<name>`, `app:<name>`, or the pull request's URL. */
    error_place: "string",
    /** A run's: the type of the deepest step that failed, the first time. */
    step_type: "?string",
    /** The message's first line, stripped. */
    error_message: "string",
    /** One occurrence as it was, cut; and its run's log, when it has one. */
    error_sample: "?string",
    log_ref: "?string",
    first_seen_at: "datetime",
    last_seen_at: "datetime",
    seen_count: "int",
    /** The version it was first and last seen in: the workflow's or the
     *  app's, or the pull request's commit. */
    first_version: "?string",
    last_version: "?string",
    /** The newest version it was ever seen in, by publish order, and when it
     *  was last seen with nothing newer in use: what a fix is told by. */
    newest_version: "?string",
    open_seen_at: "?datetime",
    /** The longest it stayed away before it came back, in seconds. */
    longest_gap: "?int",
    /** When its `CAUSED` and its `FIXED` were written; none, no date. */
    caused_at: "?datetime",
    fixed_at: "?datetime",
  }, { type_description: "One distinct error of a workflow, an app's page or a pull request's checks: how often it was seen, when, and in which versions" }),
  // Content and its kinds of media (parents before children): external
  // reference material, keyed by ref_id. A type for one platform (a YouTube
  // video, an X post) is a package's, under the kind it is. `url` is a plain
  // field, never an identifier: a child inherits its parent's identifiers
  // and no install takes one away, and parts of a piece (a clip of a video, a
  // section of a document) share its URL. A type whose items are whole pages
  // may make `url` its own identifier.
  seedType(CONTENT_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    name: "string",
    description: "?string",
    url: "?string",
    source: "?string",
    external_id: "?string",
    text: "?string",
    local_path: "?string",
    thumbnail_url: "?string",
    media_urls: "?list",
    author_handle: "?string",
    author_name: "?string",
    published_at: "?datetime",
    ingested_at: "?datetime",
    raw_metadata: "?string",
  }, {
    role: "entity",
    type_description: "External reference material such as a video, article, social media post, web page, text snippet, or image",
  }),
  // Media subtypes under Content.
  seedType(VIDEO_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    duration_seconds: "?int",
    transcript: "?string",
    views: "?int",
    likes: "?int",
    comments: "?int",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    type_description: "A video recording or stream",
  }),
  seedType(ARTICLE_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    site_name: "?string",
    word_count: "?int",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    type_description: "A long-form written article or blog post",
  }),
  seedType(SOCIAL_MEDIA_POST_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    views: "?int",
    likes: "?int",
    comments: "?int",
    shares: "?int",
    reposts: "?int",
    bookmarks: "?int",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    type_description: "A post published on a social media platform",
  }),
  seedType(WEB_PAGE_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    site_name: "?string",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    type_description: "A general web page or reference URL",
  }),
  seedType(TEXT_CONTENT_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: CONTENT_TYPE,
    role: "entity",
    type_description: "A plain text snippet, note, or excerpt",
  }),
  seedType(IMAGE_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    width: "?int",
    height: "?int",
    alt_text: "?string",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    type_description: "A still image, diagram, or photograph",
  }),
  // An account on an external platform, keyed by platform + handle: two
  // writers that see the same handle (a saved post's author, a follower)
  // meet at one node. Which platform it is lives in `platform`.
  seedType(ACCOUNT_TYPE, "account-platform-handle", ACCOUNT_INDEX, "name", "description", {
    name: "string",
    description: "?string",
    platform: "string",
    handle: "string",
    profile_url: "?string",
    external_id: "?string",
    bio: "?string",
    avatar_url: "?string",
    verified: "?boolean",
    followers_count: "?int",
  }, {
    role: "entity",
    type_description: "An account or handle on an external platform",
  }),
  // A subject or theme of discussion, study, or interest (e.g. "ufo sightings"
  // extracted from a transcript). Keyed by name so repeated mentions resolve to
  // one shared node, with `alt_names` for alias resolution.
  seedType(TOPIC_TYPE, "topic-name", ["name", "description"], "name", "description", {
    name: "string",
    description: "?string",
    alt_names: "?list",
  }, {
    role: "entity",
    type_description: "A subject or theme of discussion, study, or interest",
  }),
];

/** A word or phrase dictation learns (src/audio's fixer reads the type). */
export const LINGO_TYPE = "Lingo";
/** A mishearing dictation learned (src/steps/lib/dictation/_graph.ts): one
 *  hidden node per pair, saying dictation writes `value` for the node
 *  `entity_ref_id` (as `form`, null meaning its name). Undo and remove are
 *  soft deletes with the reason. Not searched, embedded or walked. */
export const MISHEARING_TYPE = "Mishearing";

// Dictation's vocabulary, the same on both engines: a Ladybug file seeds the
// two at open (`ladybug/registry.ts`), Neo4j at boot (`schema-seed.ts`). A
// Lingo word is keyed by its ref_id: a name key keeps only a-z and digits,
// so a word with no Latin letters (凯特) could not be one. `resolve` finds a
// word by its name or `alt_names`.
export const LINGO_SCHEMA: NodeSchema = seedType(LINGO_TYPE, "ref_id", ["name", "description"], "name", "description", {
  name: "string",
  description: "?string",
  alt_names: "?list",
  source: "?string",
  source_conversation_id: "?string",
  source_run_id: "?string",
  source_quote: "?string",
}, { role: "entity" });
// Read by dictation alone, by `entity_ref_id`.
export const MISHEARING_SCHEMA: NodeSchema = { ...seedType(MISHEARING_TYPE, "ref_id", [], "value", "value", {
  entity_ref_id: "string",
  /** What dictation writes. */
  value: "string",
  /** The written form it is heard for; absent: the entity's name. */
  form: "?string",
}, { role: "record" }), embed: false };

/** Lingo, Mishearing. */
export const VOCABULARY_TYPES: readonly NodeSchema[] = [LINGO_SCHEMA, MISHEARING_SCHEMA];

/** Why the graph's type `held` is not dictation's `ours`, or null: another
 *  key, an attribute of ours it holds as another type, or one it requires
 *  that dictation never writes (an app's own `Lingo`, keyed by its name and
 *  requiring what the app saves). Such a type is never extended or written
 *  by dictation: half of each would be neither. */
export function notDictations(held: Pick<NodeSchema, "key_spec" | "attributes">, ours: NodeSchema): string | null {
  const base = (t: string) => t.replace(/^\?/, "");
  if (held.key_spec !== ours.key_spec) return `keyed by ${held.key_spec}, not ${ours.key_spec}`;
  for (const [k, t] of Object.entries(ours.attributes)) {
    const h = held.attributes[k];
    if (h && base(h) !== base(t)) return `${k} is a ${base(h)}, not a ${base(t)}`;
  }
  for (const [k, t] of Object.entries(held.attributes)) {
    if (!t.startsWith("?") && k !== "name" && !(k in ours.attributes)) return `it requires ${k}`;
  }
  return null;
}

/** The domain each seed type has on Neo4j (`Domain_epistemic`,
 *  `Domain_general`, as jarvis's library named them, so older graphs'
 *  nodes keep their labels). A Ladybug file's seed rows name no domain. */
export const SEED_DOMAINS: Readonly<Record<string, string>> = {
  [CLAIM_TYPE]: "Epistemic",
  [CHECK_TYPE]: "Epistemic",
  [EVIDENCE_TYPE]: "Epistemic",
  [TESTCASE_TYPE]: "Epistemic",
  [CAUSE_TYPE]: "Epistemic",
  [CLAIM_TEMPLATE_TYPE]: CLAIM_TEMPLATE_DOMAIN,
  [CONCEPT_TYPE]: "General",
  [PERSON_TYPE]: "Entity",
  [PLAN_TYPE]: "General",
  [PLAN_STEP_TYPE]: "General",
  [USAGE_TYPE]: "General",
  [ERROR_TYPE]: "General",
  [CONTENT_TYPE]: "Content",
  [VIDEO_TYPE]: "Content",
  [ARTICLE_TYPE]: "Content",
  [SOCIAL_MEDIA_POST_TYPE]: "Content",
  [WEB_PAGE_TYPE]: "Content",
  [TEXT_CONTENT_TYPE]: "Content",
  [IMAGE_TYPE]: "Content",
  [ACCOUNT_TYPE]: "Entity",
  [TOPIC_TYPE]: "Content",
};

export interface SeedEdgeDef {
  edge: string;
  source: string;
  target: string;
}

/** Every (source, edge, target) the claim layer and the Concept tree
 *  write: a claim is about a workflow, a step, a job, a Concept or an app;
 *  its evidence about the version, the run or the Concept it observed, with
 *  the run or version as its source; checks test claims; claims and checks
 *  supersede their own kind. */
export const SEED_EDGES: readonly SeedEdgeDef[] = [
  { edge: "ABOUT", source: CLAIM_TYPE, target: "StrutWorkflow" },
  { edge: "ABOUT", source: CLAIM_TYPE, target: "StrutStep" },
  // A job's claim hangs off the job; its evidence is about the TURN — the
  // run (plans/job-claims.md §1–§2).
  { edge: "ABOUT", source: CLAIM_TYPE, target: "StrutJob" },
  // A claim about a Concept is checked against every run that opened its
  // page; its evidence is about the Concept, at the version the run read
  // (claims.ts, concept-version.ts).
  { edge: "ABOUT", source: CLAIM_TYPE, target: CONCEPT_TYPE },
  // An app's claims are its journeys (plans/journey-claims.md): the claim
  // hangs off the app, its evidence is about the version played, and that
  // version is its source too (nothing RAN the app).
  { edge: "ABOUT", source: CLAIM_TYPE, target: "StrutApp" },
  { edge: "ABOUT", source: EVIDENCE_TYPE, target: CONCEPT_TYPE },
  { edge: "ABOUT", source: EVIDENCE_TYPE, target: "StrutAppVersion" },
  { edge: "ABOUT", source: EVIDENCE_TYPE, target: "StrutWorkflowVersion" },
  { edge: "ABOUT", source: EVIDENCE_TYPE, target: "StrutStepVersion" },
  { edge: "ABOUT", source: EVIDENCE_TYPE, target: "StrutRun" },
  { edge: "TESTS", source: CHECK_TYPE, target: CLAIM_TYPE },
  { edge: "TESTS", source: TESTCASE_TYPE, target: CLAIM_TYPE },
  { edge: "EVIDENCED_BY", source: CLAIM_TYPE, target: EVIDENCE_TYPE },
  { edge: "PRODUCED_BY", source: EVIDENCE_TYPE, target: CHECK_TYPE },
  // A run check's evidence has the run as its source; a publish check's has
  // the version it read (verify.ts).
  { edge: "HAS_SOURCE", source: EVIDENCE_TYPE, target: "StrutRun" },
  { edge: "HAS_SOURCE", source: EVIDENCE_TYPE, target: "StrutWorkflowVersion" },
  { edge: "HAS_SOURCE", source: EVIDENCE_TYPE, target: "StrutStepVersion" },
  { edge: "HAS_SOURCE", source: EVIDENCE_TYPE, target: "StrutAppVersion" },
  { edge: "SUPERSEDES", source: CLAIM_TYPE, target: CLAIM_TYPE },
  { edge: "SUPERSEDES", source: CHECK_TYPE, target: CHECK_TYPE },
  // Cause hierarchy, target artifact, causal effect, and provenance using existing
  // directional edges (staying distinct from `Claim -[EVIDENCED_BY]-> Evidence`).
  { edge: "PARENT_OF", source: CAUSE_TYPE, target: CAUSE_TYPE },
  { edge: "ABOUT", source: CAUSE_TYPE, target: "Thing" },
  { edge: "CAUSED", source: CAUSE_TYPE, target: "Thing" },
  { edge: "HAS_SOURCE", source: CAUSE_TYPE, target: "Thing" },
  // ClaimTemplate collector workflows, claim derivation, taxonomy, and versioning
  // reusing existing generic directional edges (zero new edge types).
  ...CLAIM_TEMPLATE_REUSED_EDGES,
  { edge: "CHILD_OF", source: CONCEPT_TYPE, target: CONCEPT_TYPE },
  // The tree as every reader walks it — a parent points at its children
  // (graph/graph-get `children: "PARENT_OF"`, the seeded pages).
  { edge: "PARENT_OF", source: CONCEPT_TYPE, target: CONCEPT_TYPE },
  // The records a page is about (`about` on knowledge/add-page and
  // edit-page): the job an event happened in, the apps under a goal.
  { edge: "ABOUT", source: CONCEPT_TYPE, target: "Thing" },
  // Who launched a run, for the runs a person launches themself (the
  // projector, `personOf`): their Jamie turns, a page's or an app's runs.
  { edge: "LAUNCHED", source: PERSON_TYPE, target: "StrutRun" },
  // Who started a job: the actor of its first run, wherever it started.
  { edge: "STARTED", source: PERSON_TYPE, target: "StrutJob" },
  // Who published a version: its `actor` (the workspace store).
  { edge: "PUBLISHED", source: PERSON_TYPE, target: "StrutWorkflowVersion" },
  { edge: "PUBLISHED", source: PERSON_TYPE, target: "StrutStepVersion" },
  { edge: "PUBLISHED", source: PERSON_TYPE, target: "StrutAppVersion" },
  // Who authored a live-edit request on a job artifact.
  { edge: "AUTHORED", source: PERSON_TYPE, target: "StrutArtifactEdit" },
  // A plan (plans/plan-nodes.md): the job that keeps it, its items, the item
  // each comes after, and the job each item was done in.
  { edge: "IN_JOB", source: PLAN_TYPE, target: "StrutJob" },
  { edge: "HAS_STEP", source: PLAN_TYPE, target: PLAN_STEP_TYPE },
  { edge: "AFTER", source: PLAN_STEP_TYPE, target: PLAN_STEP_TYPE },
  { edge: "IN_JOB", source: PLAN_STEP_TYPE, target: "StrutJob" },
  // A day's use, of an app or a workflow (src/usage.ts). Never whose: a
  // member may not see who uses an app, and a raw query reads every edge.
  { edge: "ABOUT", source: USAGE_TYPE, target: "StrutApp" },
  { edge: "ABOUT", source: USAGE_TYPE, target: "StrutWorkflow" },
  // Where an error happened: a run's workflow, a page's app, the job's
  // record of a pull request (errors.ts).
  { edge: "ABOUT", source: ERROR_TYPE, target: "StrutWorkflow" },
  { edge: "ABOUT", source: ERROR_TYPE, target: "StrutApp" },
  { edge: "ABOUT", source: ERROR_TYPE, target: "StrutArtifact" },
  // Content attribution, account ownership, and topic links (inherited by all Content and Account subtypes).
  { edge: "AUTHORED_BY", source: CONTENT_TYPE, target: ACCOUNT_TYPE },
  { edge: "HAS_ACCOUNT", source: PERSON_TYPE, target: ACCOUNT_TYPE },
  { edge: "RELATED_TO", source: CONTENT_TYPE, target: TOPIC_TYPE },
];
