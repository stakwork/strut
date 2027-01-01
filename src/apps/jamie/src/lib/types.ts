// What the page reads, as the steps return it — copied from the server's
// types (src/conversations.ts, src/proposals.ts, src/artifact-refs.ts,
// src/ledger.ts), which a page cannot import. Only the fields it draws.

export interface ConversationListItem {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turns: number;
  status?: string;
  shared?: true;
  forkedFrom?: string;
  archived?: true;
  seenAt?: string;
  unread: boolean;
  running?: true;
  /** The jobs it started or continued, most recent first. */
  jobs?: ConversationJob[];
  /** Jobs past those listed. */
  moreJobs?: number;
  /** Shared, and not the viewer's yet: opening it makes it theirs. */
  team?: true;
  /** Who took its first turn (in an admin's Everyone: else whose id it is under). */
  startedBy?: string;
  /** A host's conversation (a Sphinx tribe's, `host/sphinx/…`): the host's
   *  name. Read-only here: continued where the host is, or forked. */
  host?: string;
  /** Another app's own chat with the viewer (./components/JamieEmbed): the
   *  app's name. Continued there alone, or forked, as a host's is. */
  app?: string;
  /** Its effort (`params.reasoning`), chosen by its first message: absent
   *  on one from before efforts, which runs at medium. */
  reasoning?: string;
  /** Its coding agent (`input.agent`), chosen by its first message: every
   *  turn of it runs on that one. Absent: strut's own agent. */
  agent?: string;
  /** Canonical `<provider>/<modelId>` that owns the active prompt cache. */
  cacheModel?: string;
  /** Prompt-cache mode for the active cache (`"timed"` when a guaranteed TTL
   *  applies, `"implicit"` for automatic best-effort caching; omitted when none). */
  cacheMode?: "timed" | "implicit";
  /** When its guaranteed prompt cache runs out: omitted when no guaranteed TTL applies. */
  cacheExpiresAt?: string;
  /** Latest waiting question from the conversation or one of its jobs. */
  asking?: ConversationAsk;
  /** Latest ready deliverable from the conversation or one of its jobs. */
  deliverable?: ConversationDeliverable;
}

/** A question a conversation (or one of its jobs) is waiting on the person to answer. */
export interface ConversationAsk {
  text: string;
  at: string;
  job?: string;
  jobTitle?: string;
  secret?: string;
}

/** A ready deliverable a conversation (or one of its jobs) produced. */
export interface ConversationDeliverable {
  id: string;
  kind: string;
  title: string;
  label?: string;
  summary?: string;
  url?: string;
  app?: { name: string; version?: string; input?: Record<string, string> };
  peer?: string;
  via?: string;
  job?: string;
  path?: string;
  at: string;
}

/** An account on another medium linked to the viewer (`account/links`). */
export interface AccountLink {
  /** `<kind>:<key>`. */
  account: string;
  kind: string;
  key: string;
  address?: string;
  name?: string;
  host?: string;
  at: number;
}

/** The viewer's links (`account/links`), and whether Jamie offers Connect
 *  here: false when the host links Peel in its own settings. */
export interface AccountLinks {
  links: AccountLink[];
  jamieConnect: boolean;
}

/** A link challenge naming the viewer, for Peel to sign (`account/link`). */
export interface LinkOffer {
  challenge: string;
  /** When it stops working (the server's clock). */
  exp: number;
  /** Open in Peel: `peel://strut/link?url=…&challenge=…`. */
  link: string;
  /** The link as a QR code, an SVG data URI. */
  qr: string;
}

/** A job as a list row shows it. */
export interface ConversationJob {
  job: string;
  title?: string;
  running?: true;
  /** The pull requests it delivered, newest first. */
  prs?: ConversationPr[];
  /** A question the job's newest settled turn stopped on. */
  asking?: ConversationAsk;
  /** The newest ready deliverable the job's settled turns produced. */
  deliverable?: ConversationDeliverable;
}

/** A pull request a job delivered, as it reported it. */
export interface ConversationPr {
  url: string;
  title?: string;
  /** `owner/name`. */
  repo: string;
  number: number;
  state?: string;
}

/** `conversation/list`. */
export interface ConversationList {
  conversations: ConversationListItem[];
  next?: string;
  /** The actor the list is for: a new conversation is `<viewer>/<id>`. */
  viewer?: string;
  /** The viewer is an admin here: they may list and read everyone's
   *  conversations (`everyone`, plans/jamie-app.md §2.3). */
  admin?: true;
  /** This strut is one person's (`STRUT_SOLO`, the desktop's default):
   *  nobody to share with, nobody else's to read — no Share, no Everyone. */
  solo?: true;
}

export interface TurnJob {
  job: string;
  runId: string;
  workflow?: string;
}

/** What a wake turn woke on: a job's run, or a decided proposal (`proposal`,
 *  its id; `job` the job that proposed it, if one did). Jobs come first. */
export interface WakeOn {
  job?: string;
  runId: string;
  peer?: string;
  proposal?: string;
}

export interface WakeMark extends WakeOn {
  also?: WakeOn[];
}

export interface CardField {
  label: string;
  value: string;
  kind?: "text" | "code" | "markdown" | "ref" | "diff";
  /** An error, or something deleted or overwritten: shown in place, never
   *  folded under Details. */
  danger?: boolean;
}

export interface EditableField {
  key: string;
  label: string;
  value: string;
  kind?: "text" | "multiline";
  required?: boolean;
}

export interface ProposalCard {
  v: 1;
  title: string;
  summary?: string;
  fields: CardField[];
  actions: { accept: string; reject: string };
  full: boolean;
  editable?: EditableField[];
}

export type ProposalStatus = "pending" | "accepted" | "rejected" | "applied" | "failed";

/** A proposal as a turn lists it (`ProposalBrief`). */
export interface ProposalBrief {
  id: string;
  step: string;
  title: string;
  summary?: string;
  card?: ProposalCard;
  /** Only an admin of this strut server accepts it (installing a package). */
  approver?: "admin";
  status: ProposalStatus;
  url: string;
  rationale?: string;
  createdAt: string;
  decidedAt?: string;
  /** A newer card replaced it while it waited (strut closed it): left out of the thread. */
  replacedBy?: string;
  /** The conversation thread this proposal belongs to, when any. */
  session?: string;
  /** The job whose run made this proposal, when any. */
  job?: string;
}

/** `proposal/list`. */
export interface ProposalList {
  proposals: ProposalBrief[];
  more?: true;
}

/** `proposal/get`: the whole record. */
export interface Proposal extends Omit<ProposalBrief, "url" | "decidedAt"> {
  input: unknown;
  decision?: { action: "accept" | "reject"; by?: string; at: string; input?: unknown; edits?: Record<string, string>; reason?: string };
  /** `outcome`: what the apply did, in a line of markdown (the step's `outcome`). */
  result?: { output?: unknown; outcome?: string; error?: string; at: string };
  /** Whose ask made it (`by.actor`): who decides it, unless only an admin accepts it. */
  by?: { actor?: string; job?: string; session?: string; conversation?: string };
  url?: string;
  /** Whether the page's viewer is an admin here, and whether they decide this
   *  one (`proposal/get`, a page's call): theirs, or an admin on a card only
   *  an admin accepts. `decides` is absent from a server before it. */
  viewer?: { admin: boolean; decides?: boolean };
}

/** A deliverable, resolved (`ArtifactRef`). */
export interface ArtifactRef {
  id: string;
  kind: string;
  title: string;
  label?: string;
  summary?: string;
  url?: string;
  content?: unknown;
  render?: string;
  error?: string;
  peer?: string;
  via?: string;
  job?: string;
  path?: string;
  app?: { name: string; version?: string; hash?: string; input?: Record<string, string> };
  /** A node a package keeps, `<Type>/<name>`: its claims (`kind: "claims"`). */
  node?: string;
  /** A test of a change to a page (`kind: "test"`): its id, and the page. */
  test?: string;
  concept?: string;
}

/** A job run a wake woke on, and what it delivered. */
export interface Delivery {
  job: string;
  runId: string;
  workflow: string;
  artifacts: ArtifactRef[];
}

export interface UnknownTerm {
  word: string;
  suggestion?: string;
}

export interface ConversationTurn {
  turn: number;
  runId: string;
  workflow: string;
  at: string;
  by?: string;
  status: string;
  prompt?: string;
  wake?: WakeMark | true;
  /** A wake's job runs here, each with what it delivered. */
  delivered?: Delivery[];
  /** Every job run this wake woke on is a local job that stopped with an `ask`. */
  wakeAsked?: true;
  attachments?: Array<{ name: string; mediaType: string; size: number; path?: string }>;
  text?: string;
  ask?: string;
  /** The NAME of a secret the reply asks for: a masked box under the question. */
  secret?: string;
  artifacts?: ArtifactRef[];
  error?: string;
  proposals: ProposalBrief[];
  jobs: TurnJob[];
  /** What the turn's run took, once it settled. */
  details?: TurnDetails;
  /** The Concepts its run read or was given, in the order it first did. */
  concepts?: RunConcept[];
  /** Unfamiliar or out-of-context words flagged on a human turn for inline Lingo approval. */
  unknownTerms?: UnknownTerm[];
  /** While it runs: its newest tool call, or its reply as it begins, in a
   *  person's words ("Searching the web", "Writing the reply") and when it
   *  started (strut's src/turn-doing.ts). */
  doing?: { text: string; at: string };
}

/** How a run touched a Concept, strongest first (strut's `ConceptUse`,
 *  src/run-concepts.ts): edited, opened, listed its neighbours, was given
 *  it, saw it in search results. */
export type ConceptUse = "proposed" | "opened" | "neighbors" | "injected" | "searched";

/** One Concept a run read or was given (strut's `RunConcept`): on a
 *  conversation turn, and on each run of `job/get`. */
export interface RunConcept {
  ref_id: string;
  name: string;
  peer?: string;
  /** Every way the run touched it, strongest first. */
  uses: ConceptUse[];
  /** When the run first read it; one it was only given, when it was given it. */
  at: string;
  /** The step of the run's plan under way when it first read it (strut's
   *  `RunConcept.step`): absent when read before any plan. */
  step?: string;
  /** True when this Concept is sourced from git (strut's own or a package's). */
  seeded?: boolean;
  /** Repository the seeded Concept comes from (`host/owner/name`), when known. */
  seededRepo?: string;
}

/** Token counts for a run (`src/pricing.ts` `TokenUsage`). */
export interface TokenUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
}

/** strut's `TurnDetails`: shown under a turn, and in a job card for the
 *  job's run, when details are on. */
export interface TurnDetails {
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  model?: string;
  reasoning?: string;
  modelCalls?: number;
  tokens?: number;
  usage?: TokenUsage;
  /** Dollars. */
  cost?: number;
  /** Context window occupancy at the end of the agent's last model call. */
  context?: { used: number; limit: number };
  /** Number of context compactions performed during the run. */
  compactions?: number;
  /** Calls per tool. */
  tools?: Record<string, number>;
  /** Steps that failed, after their retries. */
  errors?: number;
  /** Attempts a step made again after failing. */
  retries?: number;
}

/** `conversation/get`. */
/** A node a chat or a job is linked to, as conversation/get and job/get name it. */
export interface AboutView {
  node: string;
  type?: string;
  name?: string;
  status?: string;
  why?: string;
  by: string;
  auto?: true;
  at: string;
  /** Opens the node in the app that shows it. */
  open: string;
}

export interface ConversationView {
  conversation: ConversationListItem;
  /** The nodes it is linked to. */
  about?: AboutView[];
  participants: string[];
  /** Job ids linked to this conversation (direct and spawned child jobs). */
  jobs?: string[];
  /** Newest first. */
  turns: ConversationTurn[];
  next?: number;
  rev: number;
}

export type LastVerify =
  | { ran: true }
  | { pending: true }
  | { planned: string }
  | { skipped: string; reason?: string };

export interface LedgerClaim {
  id: string;
  text: string;
  status: "supported" | "refuted" | "unknown" | "stale";
  assertedOnly: boolean;
  unverified: number;
  latest?: { content?: string; observed_at?: number; mode?: string; about?: string; locator?: { url?: string; file?: string } };
  checks: Array<{ id: string; name: string; external?: true; lastVerify?: LastVerify }>;
}

/** `job/get`: what the cards read. */
export interface JobView {
  job: string;
  /** The nodes it is linked to. */
  about?: AboutView[];
  title?: string;
  workflow?: string;
  busy?: unknown;
  actors?: string[];
  /** Each run's `details` once it settled: what the job's own run took. */
  runs: Array<{ workflow: string; runId: string; status: string; at?: string; parentRunId?: string; durationMs?: number; error?: string; concepts?: RunConcept[]; details?: TurnDetails }>;
  artifacts?: Array<ArtifactRef & { runId?: string }>;
  text?: string;
  claims?: LedgerClaim[] | null;
  /** What the job keeps alive beyond a run (a pod), as its tool wrote it. */
  holds?: JobHold[];
  urls?: Record<string, string>;
  /** Every file in its directory, relative to it: `plan.md` when it keeps a plan. */
  files?: string[];
}

/** One of a job's holds (src/jobs.ts `JobHold`), the fields the card reads. */
export interface JobHold {
  /** The resource's own id (a pod id). */
  id: string;
  /** What it is, in the tool's words ("pod"). */
  kind: string;
  /** When the hold was last written. */
  since?: string;
  /** The tool's note: a pod's is its workspace's name. */
  note?: string;
  /** Its address, once it has one. */
  url?: string;
  /** More addresses on it, by name (`{ admin: "https://…" }`). */
  links?: Record<string, string>;
}

/** `run/get`: a run's summary. */
export interface RunSummary {
  runId: string;
  workflow?: string;
  status: string;
  output?: unknown;
  error?: { message: string } | string;
  durationMs?: number;
  artifacts?: ArtifactRef[];
  job?: string;
  title?: string;
}

/** `acp/agents`: the coding agents a turn can run on here. */
export interface AgentList {
  agents: Array<{ name: string; title: string; available: boolean }>;
}

/** `acp/models`: the models one coding agent offers, its own default left out. */
export interface AgentModelList {
  models: Array<{ id: string; name: string }>;
}

/** Prompt cache behavior per provider and model (`src/aieo/cache.ts`). */
export type PromptCacheMode = "timed" | "implicit" | "none";

export interface PromptCachePolicy {
  mode: PromptCacheMode;
  ttlMs?: number;
  effortInvalidates: boolean;
}

/** One entry from `llm/models`. */
export interface ModelOption {
  name: string;
  provider: string;
  modelId: string;
  alias?: string;
  default: boolean;
  available: boolean;
  cache?: PromptCachePolicy;
}

/** `llm/models`. */
export interface ModelCatalog {
  default: string;
  models: ModelOption[];
  /** Active internal model for opt-in Workflow Builder routing (`STRUT_WORKFLOW_BUILDER_MODEL`), when configured on the server. */
  workflowBuilderModel?: string;
}
