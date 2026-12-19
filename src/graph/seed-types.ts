/**
 * The types strut's own code writes beside its Strut bookkeeping, seeded on
 * BOTH engines (plans/ontology.md): the truth layer — `Claim`, `Check`,
 * `Evidence` (plans/claims.md) — and `Concept`, the pages the builder, the
 * job agent and the orchestrator read (`context/concept`), with the edge
 * rules between them and the Strut types.
 *
 * They keep jarvis's names and key specs, so a fresh graph's ids and keys
 * match a swarm's, but declare exactly the attributes strut writes and
 * reads (`claims.ts`'s field lists, `concept-seed.ts`), and `Person`, whom
 * the projector links to the runs they launch, and `Plan` / `PlanStep`, a
 * job's plan and its items (plans/plan-nodes.md). Beside them, dictation's
 * vocabulary (`VOCABULARY_TYPES`: `Lingo`, `Mishearing`), strut's own names.
 * Every other type is created at runtime (`graph/create-schema`, an app's
 * `data.graph`, a package).
 *
 *   - A Ladybug file seeds them at open with the rest of its ontology
 *     (`ladybug/registry.ts`), adding its own types on top (the record
 *     types).
 *   - Neo4j seeds each one at boot ONLY WHEN IT IS MISSING
 *     (`schema-seed.ts`), through `createNodeSchema`, the call an agent
 *     makes. On a swarm jarvis's own rows for these names are already
 *     there, and they are jarvis's: nothing is extended. A vocabulary type
 *     the graph holds already is extended only when it is dictation's
 *     (`notDictations`), and otherwise left as it is.
 *
 * Pure: no engine.
 */
import { CHECK_TYPE, CLAIM_TYPE, EVIDENCE_TYPE, TESTCASE_TYPE } from "./claims.js";
import type { NodeSchema } from "./schema-resolver.js";
import type { AttrType } from "./strut-schemas.js";

export const CONCEPT_TYPE = "Concept";
/** A person; the user is the one Person marked `is_owner` (no `Self` type). */
export const PERSON_TYPE = "Person";
/** A plan a job keeps in its `plan.md` (plans/plan-nodes.md), and one of its
 *  items. Written by the projector from the file's items block (plans.ts). */
export const PLAN_TYPE = "Plan";
export const PLAN_STEP_TYPE = "PlanStep";
/** External reference material (videos, articles, posts, pages, text, images). */
export const CONTENT_TYPE = "Content";
export const VIDEO_TYPE = "Video";
export const ARTICLE_TYPE = "Article";
export const SOCIAL_MEDIA_POST_TYPE = "SocialMediaPost";
export const WEB_PAGE_TYPE = "WebPage";
export const TEXT_CONTENT_TYPE = "TextContent";
export const IMAGE_TYPE = "Image";
export const YOUTUBE_VIDEO_TYPE = "YouTubeVideo";
export const VIMEO_VIDEO_TYPE = "VimeoVideo";
export const TIKTOK_POST_TYPE = "TikTokPost";
export const X_POST_TYPE = "XPost";
export const REDDIT_POST_TYPE = "RedditPost";
export const FACEBOOK_POST_TYPE = "FacebookPost";
/** An account or handle on an external platform, linked to Content and Person. */
export const ACCOUNT_TYPE = "Account";
export const SOCIAL_MEDIA_ACCOUNT_TYPE = "SocialMediaAccount";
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
  rules: Pick<NodeSchema, "parent" | "role" | "identifiers" | "type_description"> = {},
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

/** Claim, Check, Evidence, TestCase, Concept, Person, Plan, PlanStep. */
export const SEED_TYPES: readonly NodeSchema[] = [
  seedType(CLAIM_TYPE, "claim-id", ["name", "claim_text", "speaker_name"], "name", "claim_text", {
    id: "string",
    name: "?string",
    claim_text: "string",
    speaker_name: "?string",
    belief_valid_from: "?datetime",
    belief_valid_to: "?datetime",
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
  }),
  seedType(EVIDENCE_TYPE, "evidence-id", ["name", "description", "content"], "name", "description", {
    id: "string",
    name: "?string",
    description: "?string",
    content: "?string",
    evidence_mode: "?string",
    evidence_status: "?string",
    observed_at: "?datetime",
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
  }), embed: false },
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
  // Content hierarchy (ordered parents-before-children): external reference
  // material keyed by ref_id with url as a unique identifier, so two ingests
  // of the same URL resolve to one node while URL-less notes/text still work.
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
    identifiers: ["url"],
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
    identifiers: ["url"],
    type_description: "A video recording or stream",
  }),
  seedType(ARTICLE_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    site_name: "?string",
    word_count: "?int",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    identifiers: ["url"],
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
    identifiers: ["url"],
    type_description: "A post published on a social media platform",
  }),
  seedType(WEB_PAGE_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    site_name: "?string",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A general web page or reference URL",
  }),
  seedType(TEXT_CONTENT_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: CONTENT_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A plain text snippet, note, or excerpt",
  }),
  seedType(IMAGE_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {
    width: "?int",
    height: "?int",
    alt_text: "?string",
  }, {
    parent: CONTENT_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A still image, diagram, or photograph",
  }),
  // Source subtypes under Video and SocialMediaPost.
  seedType(YOUTUBE_VIDEO_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: VIDEO_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A video published on YouTube",
  }),
  seedType(VIMEO_VIDEO_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: VIDEO_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A video published on Vimeo",
  }),
  seedType(TIKTOK_POST_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: SOCIAL_MEDIA_POST_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A post published on TikTok",
  }),
  seedType(X_POST_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: SOCIAL_MEDIA_POST_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A post published on X (formerly Twitter)",
  }),
  seedType(REDDIT_POST_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: SOCIAL_MEDIA_POST_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A post published on Reddit",
  }),
  seedType(FACEBOOK_POST_TYPE, "ref_id", CONTENT_INDEX, "name", "description", {}, {
    parent: SOCIAL_MEDIA_POST_TYPE,
    role: "entity",
    identifiers: ["url"],
    type_description: "A post published on Facebook",
  }),
  // External accounts (parent before child), keyed by platform + handle.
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
  seedType(SOCIAL_MEDIA_ACCOUNT_TYPE, "socialmediaaccount-platform-handle", ACCOUNT_INDEX, "name", "description", {}, {
    parent: ACCOUNT_TYPE,
    role: "entity",
    type_description: "A social media account on a platform such as X, YouTube, TikTok, Reddit, or Facebook",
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

/** The domain each seed type has on Neo4j: jarvis's, so a fresh graph's
 *  nodes carry the labels a swarm's do (`Domain_epistemic`,
 *  `Domain_general`). A Ladybug file's seed rows name no domain. */
export const SEED_DOMAINS: Readonly<Record<string, string>> = {
  [CLAIM_TYPE]: "Epistemic",
  [CHECK_TYPE]: "Epistemic",
  [EVIDENCE_TYPE]: "Epistemic",
  [TESTCASE_TYPE]: "Epistemic",
  [CONCEPT_TYPE]: "General",
  [PERSON_TYPE]: "Entity",
  [PLAN_TYPE]: "General",
  [PLAN_STEP_TYPE]: "General",
  [CONTENT_TYPE]: "Content",
  [VIDEO_TYPE]: "Content",
  [ARTICLE_TYPE]: "Content",
  [SOCIAL_MEDIA_POST_TYPE]: "Content",
  [WEB_PAGE_TYPE]: "Content",
  [TEXT_CONTENT_TYPE]: "Content",
  [IMAGE_TYPE]: "Content",
  [YOUTUBE_VIDEO_TYPE]: "Content",
  [VIMEO_VIDEO_TYPE]: "Content",
  [TIKTOK_POST_TYPE]: "Content",
  [X_POST_TYPE]: "Content",
  [REDDIT_POST_TYPE]: "Content",
  [FACEBOOK_POST_TYPE]: "Content",
  [ACCOUNT_TYPE]: "Entity",
  [SOCIAL_MEDIA_ACCOUNT_TYPE]: "Entity",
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
  { edge: "CHILD_OF", source: CONCEPT_TYPE, target: CONCEPT_TYPE },
  // The tree as jarvis keeps it and every reader walks it — a parent points
  // at its children (graph/graph-get `children: "PARENT_OF"`, the seeded
  // pages).
  { edge: "PARENT_OF", source: CONCEPT_TYPE, target: CONCEPT_TYPE },
  // Who launched a run, for the runs a person launches themself (the
  // projector, `personOf`): their Jamie turns, a page's or an app's runs.
  { edge: "LAUNCHED", source: PERSON_TYPE, target: "StrutRun" },
  // Who started a job: the actor of its first run, wherever it started.
  { edge: "STARTED", source: PERSON_TYPE, target: "StrutJob" },
  // A plan (plans/plan-nodes.md): the job that keeps it, its items, the item
  // each comes after, and the job each item was done in.
  { edge: "IN_JOB", source: PLAN_TYPE, target: "StrutJob" },
  { edge: "HAS_STEP", source: PLAN_TYPE, target: PLAN_STEP_TYPE },
  { edge: "AFTER", source: PLAN_STEP_TYPE, target: PLAN_STEP_TYPE },
  { edge: "IN_JOB", source: PLAN_STEP_TYPE, target: "StrutJob" },
  // Content attribution, account ownership, and topic links (inherited by all Content and Account subtypes).
  { edge: "AUTHORED_BY", source: CONTENT_TYPE, target: ACCOUNT_TYPE },
  { edge: "HAS_ACCOUNT", source: PERSON_TYPE, target: ACCOUNT_TYPE },
  { edge: "RELATED_TO", source: CONTENT_TYPE, target: TOPIC_TYPE },
];
