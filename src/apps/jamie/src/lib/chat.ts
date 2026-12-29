// The chat's pure parts — tested by src/apps/jamie.test.ts: the turn's
// context (the time where the person is, where the reply is read), the
// list's day groups, new conversation ids, the composer's drafts, what a refused send means, the
// composer's "/Concept" trigger and its model picker. Nothing here imports
// React or the kit.

import type { AccountLinks, AgentList, AgentModelList, ConversationListItem, ConversationTurn, ModelCatalog, PromptCacheMode, PromptCachePolicy, WakeMark } from "./types";

/** What the person sees beside a reply, wherever the thread is. */
const READ_HERE =
  "your reply is read in full, and each job you start shows under it as a card the person opens — its reply, what it made, its checks, and any question it stopped on (`Asks:`). When a job stops for the person's answer, its card already shows the question: stay silent with `[silent]` unless you have something new to add beyond its card, and never repeat its question in `ask` or `text`. ";
/** Where this conversation is read, as the orchestrator's `context.where`
 *  says it (plans/jamie-app.md §1.3). */
export const WHERE = `In the assistant app: ${READ_HERE}A secret your question names (\`ask.secret\`) gets a masked box under it. `;

/** "Wed 4 Nov 2026, 14:02, Europe/London. ": the time where the person is,
 *  as Hive writes it (`orchestratorContextLine`) — UTC when the zone is
 *  missing or not one. */
export function timeLine(now: Date, timeZone?: string): string {
  const zone = timeZone?.trim() || "UTC";
  const format = (tz: string) =>
    new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: tz,
    }).format(now);
  try {
    return `${format(zone)}, ${zone}. `;
  } catch {
    return `${format("UTC")}, UTC. `;
  }
}

/** A closing sentence that asks the person for something: a question, a
 *  request ("I'd also need the names of your shops."), or one that tells
 *  them how to answer ("Reply \"yes\" with those, or change anything."). */
const ASKS = /\?["\u201d')\]]*$|^(also |and |then |so |just )?(please )?(send|tell|let me know|reply|answer|attach|confirm|share|upload)\b|\b(i|i'd|i would|we) (also )?need\b/i;

/**
 * The reply as Jamie shows it above the turn's `ask`: the model is told the
 * question shows apart, under the reply, yet often asks it at the end of
 * `text` too, in other words. So when there is an `ask`, the reply's last
 * paragraph loses its closing sentences that ask for something, and the
 * question shows once, in its box. A list, a paragraph left with nothing,
 * or a reply that would be empty is left as it is.
 */
export function withoutAsk(text: string, ask: string | undefined): string {
  if (!ask?.trim()) return text;
  const paragraphs = text.trimEnd().split(/\n\s*\n/);
  const last = paragraphs.at(-1) ?? "";
  if (/^\s*([-*+]|\d+[.)])\s/m.test(last)) return text;
  const sentences = last.match(/[^.!?]+[.!?]+["\u201d')\]]*\s*|[^.!?]+$/g) ?? [last];
  let keep = sentences.length;
  while (keep > 0 && ASKS.test(sentences[keep - 1]!.trim())) keep--;
  if (keep === sentences.length) return text;
  const rest = sentences.slice(0, keep).join("").trim();
  const out = [...paragraphs.slice(0, -1), ...(rest ? [rest] : [])].join("\n\n").trimEnd();
  return out || text;
}

/** The orchestrator's `input.context` for a turn sent now. It is told `line`
 *  alone on a person's turn, and `where` again on a wake (src/wake.ts). */
export function turnContext(now: Date, timeZone?: string, where = WHERE): { line: string; where: string; timeZone?: string } {
  const zone = timeZone?.trim();
  return { line: timeLine(now, zone) + where, where, ...(zone ? { timeZone: zone } : {}) };
}

/** `WHERE` for a thread inside another app (`JamieEmbed`): the app, the
 *  place in it the person is at, and what else the app says about it. */
export function whereInApp(app: string, place?: string, about?: string): string {
  const said = [place ? `They are at: ${place}.` : "", about?.trim() ?? ""].filter(Boolean).join(" ");
  return `In the app "${app}", beside what it shows: ${READ_HERE}A secret your question names (\`ask.secret\`) gets a masked box in Jamie, which a button under the question opens. A change that needs their approval is made in Jamie too, not from here. ${said ? `${said} ` : ""}`;
}

/** A local day's key: the list groups by the viewer's own days. */
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

/** "Today", "Yesterday", or a short date ("Oct 13"; with the year when not this one). */
export function dayLabel(date: Date, now: Date): string {
  if (dayKey(date) === dayKey(now)) return "Today";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (dayKey(date) === dayKey(yesterday)) return "Yesterday";
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(date.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}

export interface DayGroup<T> {
  key: string;
  label: string;
  items: T[];
}

/** Rows (newest first) under their day's label, in the order they came. */
export function groupByDay<T extends Pick<ConversationListItem, "updatedAt">>(items: readonly T[], now: Date): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const date = new Date(item.updatedAt);
    const key = Number.isNaN(date.getTime()) ? "?" : dayKey(date);
    const last = groups[groups.length - 1];
    if (last?.key === key) last.items.push(item);
    else groups.push({ key, label: key === "?" ? "Earlier" : dayLabel(date, now), items: [item] });
  }
  return groups;
}

/** A new conversation's id: the viewer's own namespace, `<viewer>/<12 hex>`
 *  — what `conversation/fork` mints, and what a first-party page's turn
 *  opens as itself. */
export function newConversationId(viewer: string, random: () => number = Math.random): string {
  let hex = "";
  for (let i = 0; i < 12; i++) hex += Math.floor(random() * 16).toString(16);
  return `${viewer}/${hex}`;
}

/** True when `conversation/get` answered that the session has no turns yet. */
export function isConversationNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return /\bNo conversation\b/.test(msg);
}

/** A new chat's id inside another app: strut keeps it under
 *  `app/<app>/<viewer>/`, so it names no viewer. */
export function newAppSessionId(random: () => number = Math.random): string {
  return newConversationId("chat", random).replace("/", "-");
}

/** The composer's unsent text, kept per viewer (`useAppState`; a framed page
 *  has no browser storage) under `draft:<slot>`: a conversation's id, or
 *  `NEW_CHAT` for the new chat, which every New chat shares. */
export const NEW_CHAT = "new";
/** A draft untouched this long reads empty, and is dropped. */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export interface Draft {
  text: string;
  /** When it was last typed in (ms). */
  at: number;
}
const DRAFT = "draft:";
export const draftKey = (slot: string) => DRAFT + slot;
export const draftOf = (text: string, at: number): Draft | undefined => (text ? { text, at } : undefined);

/** A kept draft's text: "" for none, or one past `DRAFT_TTL_MS`. */
export function draftText(saved: unknown, now: number): string {
  const d = saved as Partial<Draft> | null | undefined;
  return typeof d?.text === "string" && typeof d.at === "number" && now - d.at < DRAFT_TTL_MS ? d.text : "";
}

/** The viewer's state keys that are drafts reading empty: what to drop. */
export function staleDrafts(state: Record<string, unknown>, now: number): string[] {
  return Object.keys(state).filter((k) => k.startsWith(DRAFT) && !draftText(state[k], now));
}

/** Is `id` the viewer's own (`<viewer>`, `<viewer>/…`)? */
export function isOwn(id: string, viewer: string | undefined): boolean {
  return !!viewer && (id === viewer || id.startsWith(`${viewer}/`));
}

/** May the viewer add to this conversation (plans/jamie-app.md §2.2)? Their
 *  own id, one they took a turn in, or a shared one. An admin reads anyone's
 *  (§2.3) and continues only these: the rest is read-only, with Continue here. */
export function mayContinue(view: { conversation: Pick<ConversationListItem, "shared">; participants: readonly string[] }, session: string, viewer: string | undefined): boolean {
  return isOwn(session, viewer) || (!!viewer && view.participants.includes(viewer)) || !!view.conversation.shared;
}

/** Whose a conversation of an admin's Everyone is, as it says it: the
 *  person whose id it is under (`<actor>/…`: a fork's first turns are its
 *  source's), else who started it (Hive's bare ids, a host's), else where a
 *  host's is continued. */
export function ownerLabel(item: Pick<ConversationListItem, "id" | "startedBy" | "host">): string {
  const under = !item.host && item.id.includes("/") ? item.id.slice(0, item.id.indexOf("/")) : undefined;
  return under ?? item.startedBy ?? (item.host ? hostPlace(item.host) : "");
}

/** Opened from an admin's Everyone as a reader (`everyone`), unless it is
 *  plainly the viewer's own: their id, or a conversation they started. */
export function readsAsAdmin(item: Pick<ConversationListItem, "id" | "startedBy">, viewer: string | undefined): boolean {
  return !isOwn(item.id, viewer) && !(viewer && item.startedBy === viewer);
}

/** What a refused send means to the person. */
export type SendRefusal = { kind: "busy"; text: string } | { kind: "not-yours"; text: string } | { kind: "error"; text: string };

export const BUSY_NOTICE = "Still on your last message — send this once the reply is in.";
/** A person may continue a conversation they took a turn in, or a shared
 *  one (plans/jamie-app.md §2.2): someone who only read one while it was
 *  shared, and it has since been unshared, is refused. */
export const NOT_YOURS_NOTICE = "This is someone else's conversation, and it is no longer shared: you can't add to it. Start a new chat to carry on.";

/** What a link to a conversation the viewer may not read says. Strut answers
 *  one that does not exist and one that is not theirs alike, so it says both. */
export const NOT_SHARED_NOTICE = "This chat isn't shared with you, or it no longer exists. Ask whoever sent you the link to share it with the team.";

/** A refused read (`conversation/get`) as the person reads it: the notice
 *  for a conversation that is not theirs to read, else null (another error,
 *  shown as it is). */
export function readRefusal(message: string): string | null {
  return /\bNo conversation ".*" \(or not yours to read\)/.test(message) ? NOT_SHARED_NOTICE : null;
}

export function sendRefusal(message: string): SendRefusal {
  if (/\bsession_busy:/.test(message) || /\bjob_busy:/.test(message)) return { kind: "busy", text: BUSY_NOTICE };
  if (/\bconversation_not_yours:/.test(message)) return { kind: "not-yours", text: NOT_YOURS_NOTICE };
  return { kind: "error", text: message };
}

/** A turn its coding agent refused because the person is not signed in to it
 *  (acp/prompt's `sign_in: <agent> is not signed in. Run `<command>` …`): the
 *  agent's name and the command that signs them in, when there is one. Null
 *  for any other error. */
export function signInOf(error: string | undefined): { agent: string; command?: string } | null {
  const m = /\bsign_in: (.+?) is not signed in\./.exec(error ?? "");
  if (!m) return null;
  const command = /`([^`]+)`/.exec(error!.slice(m.index + m[0].length))?.[1];
  return { agent: m[1]!, ...(command ? { command } : {}) };
}

/** Each job's newest card in a thread (turns oldest first): the job's run
 *  that card shows, by job. */
export function newestJobCards(turns: ReadonlyArray<Pick<ConversationTurn, "jobs">>): Map<string, string> {
  const cards = new Map<string, string>();
  for (const t of turns) for (const j of t.jobs) cards.set(j.job, j.runId);
  return cards;
}

/** A turn still going: no settled status yet. */
export function inFlight(status: string | undefined): boolean {
  return status === "running" || status === "paused" || status === "pending" || status === "cancelling";
}

/** A wake turn the orchestrator answered with `[silent]`: nothing to show. */
export function silentReply(text: string | undefined): boolean {
  return (text ?? "").trim() === "[silent]";
}

/** Every job a wake woke on has its card in the thread, whose pill already
 *  says it ended; a decided proposal's card is in the thread, saying so. */
export function wakeCarded(wake: WakeMark | true, carded: ReadonlySet<string>): boolean {
  return wake !== true && [wake, ...(wake.also ?? [])].every((w) => w.proposal !== undefined || (w.job !== undefined && carded.has(w.job)));
}

/** A wake turn whose woken job(s) all stopped with a question and already
 *  have a JobCard in the thread (and the wake neither continued/started a job
 *  nor proposed anything): the job card owns the questions, so Jamie hides
 *  any repetitive wake summary or duplicate ask box beneath it. */
export function wakeOwnedByCard(
  turn: Pick<ConversationTurn, "wake" | "wakeAsked" | "jobs" | "proposals">,
  carded: ReadonlySet<string>,
): boolean {
  if (!turn.wake || !turn.wakeAsked) return false;
  if (turn.jobs.length > 0 || turn.proposals.length > 0) return false;
  return wakeCarded(turn.wake, carded);
}

// ── the composer's "/Concept" ──────────────────────────────────────────────

export interface SlashTrigger {
  /** Where the "/" is. */
  start: number;
  /** What was typed after it, up to the caret (no whitespace). */
  query: string;
}

/** An in-progress "/concept" before the caret: a "/" that begins a word,
 *  with no whitespace up to the caret — never one inside a path or a URL
 *  (Hive's `detectSlashTrigger`). */
export function detectSlash(text: string, caret: number): SlashTrigger | null {
  const before = text.slice(0, caret);
  const m = /(?:^|\s)\/(\S*)$/.exec(before);
  if (!m) return null;
  return { start: before.length - m[1]!.length - 1, query: m[1]! };
}

/** The "/query" replaced with "/Concept Name ", and the caret after it. */
export function insertSlash(text: string, trigger: SlashTrigger, name: string): { text: string; caret: number } {
  const end = trigger.start + 1 + trigger.query.length;
  const before = text.slice(0, trigger.start);
  const inserted = `/${name} `;
  return { text: before + inserted + text.slice(end), caret: before.length + inserted.length };
}

// ── the composer's model picker ────────────────────────────────────────────

/** One choice in the picker: its pick, and what a person reads in its list. */
export interface Choice {
  value: string;
  name: string;
}

/** The picker's choices, in groups: each coding agent `acp/agents` says can
 *  run here under its title — "Default" (`agent:<name>`: the agent on its
 *  own default) and each model `acp/models` says it offers
 *  (`agent:<name>:<id>`) — then, under Models, "Default" (`""`: no
 *  `params.model`, so the turn runs on the deployment's default) and each
 *  model `llm/models` says people may pick, the deployment's own list when
 *  it has one. One group with no heading when no agent can run. Once a
 *  conversation has started (`started`): its agent's group alone (strut
 *  holds it to that agent; its model is the person's to change), or the
 *  models alone for one on strut's own agent. An agent's models not read
 *  yet are left out. */
export function modelChoices(
  catalog: ModelCatalog | undefined,
  agents?: AgentList,
  agentModels: Readonly<Record<string, AgentModelList | undefined>> = {},
  started: { agent?: string } | null = null,
): Array<{ heading?: string; items: Choice[] }> {
  const ofAgent = (name: string, title: string) => ({
    heading: title,
    items: [{ value: agentPick(name), name: "Default" }, ...(agentModels[name]?.models ?? []).map((m) => ({ value: agentPick(name, m.id), name: m.name }))],
  });
  if (started?.agent) return [ofAgent(started.agent, agentTitle(started.agent, agents))];
  const listed = (catalog?.models ?? []).filter((m) => m.available);
  const models: Choice[] = [{ value: "", name: "Default" }, ...listed.map((m) => ({ value: m.name, name: m.alias ? `${m.alias} · ${m.provider}` : m.name }))];
  const coding = started ? [] : (agents?.agents ?? []).filter((a) => a.available);
  return coding.length ? [...coding.map((a) => ofAgent(a.name, a.title)), { heading: "Models", items: models }] : [{ items: models }];
}

/** What the chip says for a pick: "Claude Code", "Claude Code · Opus 5.5"
 *  (the model's id until the agent's models are read), a model's name, or
 *  "Default". */
export function pickLabel(pick: string, catalog: ModelCatalog | undefined, agents?: AgentList, agentModels: Readonly<Record<string, AgentModelList | undefined>> = {}): string {
  const agent = pickedAgent(pick);
  if (agent) {
    const model = pickedAgentModel(pick);
    const name = agentModels[agent]?.models.find((m) => m.id === model)?.name ?? model;
    return [agentTitle(agent, agents), name].filter(Boolean).join(" · ");
  }
  if (!pick) return "Default";
  const m = catalog?.models.find((x) => x.name === pick);
  return m?.alias ? `${m.alias} · ${m.provider}` : pick;
}

/** A coding agent as a person reads it: its title from `acp/agents`, else its name. */
function agentTitle(name: string, agents: AgentList | undefined): string {
  return agents?.agents.find((a) => a.name === name)?.title ?? name;
}

/** A coding agent's pick, kept beside the models': `agent:<name>` on its own
 *  default, `agent:<name>:<model>` on one of the models it offers. */
export const agentPick = (name: string, model = ""): string => `agent:${name}${model ? `:${model}` : ""}`;

/** The coding agent a pick names, or `""` for a model's pick or Default. */
export function pickedAgent(pick: string): string {
  if (!pick.startsWith("agent:")) return "";
  const rest = pick.slice("agent:".length);
  const at = rest.indexOf(":");
  return at < 0 ? rest : rest.slice(0, at);
}

/** The agent's model a pick names (`agent:<name>:<model>`), or `""` for the
 *  agent's own default and for any other pick. */
export function pickedAgentModel(pick: string): string {
  const agent = pickedAgent(pick);
  return agent && pick.length > `agent:${agent}:`.length ? pick.slice(`agent:${agent}:`.length) : "";
}

/** What a turn the composer sends goes with, from the remembered pick:
 *  - before a conversation's first message (`started` null): the pick while
 *    it is still listed, else Default; and Default only when the
 *    deployment's default model can run here, else the first coding agent
 *    that can start (a server with no model key runs on the person's own);
 *  - after, for a conversation on an agent, the pick when it is one of that
 *    agent's (strut holds every turn of it to that one, on the model the
 *    turn names), else nothing: the agent's default; for one that is not,
 *    only a model: another agent could not continue its thread.
 *  An agent's model it no longer offers (`agentModels`) is its default.
 *  Until the lists are read, the pick stands. */
export function turnPick(
  pick: string,
  started: { agent?: string } | null,
  catalog: ModelCatalog | undefined,
  agents: AgentList | undefined,
  agentModels: Readonly<Record<string, AgentModelList | undefined>> = {},
): string {
  const agent = pickedAgent(pick);
  const offered = () => {
    const model = pickedAgentModel(pick);
    const list = agentModels[agent];
    return !model || !list || list.models.some((m) => m.id === model) ? pick : agentPick(agent);
  };
  if (started) return started.agent ? (agent === started.agent ? offered() : "") : agent ? "" : sentModel(pick, catalog);
  if (!catalog || !agents) return pick;
  const listed = agent ? agents.agents.some((a) => a.available && a.name === agent) : sentModel(pick, catalog) === pick;
  if (pick && listed) return agent ? offered() : pick;
  if (catalog.models.some((m) => m.available && m.name === catalog.default)) return "";
  const first = agents.agents.find((a) => a.available);
  return first ? agentPick(first.name) : "";
}

/** The model a turn sends: the remembered pick while `llm/models` still
 *  lists it, else `""` — Default, no `params.model` (an admin took it off
 *  the list, or its key went). The pick is kept, so it comes back if the
 *  model does. Until the list is read the pick stands: the gateway still
 *  refuses a model it does not allow. */
export function sentModel(pick: string, catalog: ModelCatalog | undefined): string {
  if (!pick || !catalog) return pick;
  return catalog.models.some((m) => m.available && m.name === pick) ? pick : "";
}

/** What a turn the page launches carries: `{ params: { model, reasoning }
 *  }`, each when set — no model for Default, and an effort whenever effort
 *  is unlocked (`resolveEffortState`). A person's message and the
 *  job turns the cards send (Fix, a captcha's answer, a stored secret) alike
 *  — and the jobs a message starts get its model from strut — so a
 *  conversation and its jobs run on one model. */
export function modelParams(
  model: string,
  effort = "",
  useWorkflowBuilderModel = false,
): { params?: { model?: string; reasoning?: string; useWorkflowBuilderModel?: boolean } } {
  const params = {
    ...(model ? { model } : {}),
    ...(effort ? { reasoning: effort } : {}),
    ...(useWorkflowBuilderModel ? { useWorkflowBuilderModel: true } : {}),
  };
  return Object.keys(params).length ? { params } : {};
}

/** Canonical `<provider>/<modelId>` the composer names: a model pick as it
 *  is, `""` for Default and for a coding agent's pick (where the Effort chip
 *  is hidden). Default is not the catalog's default: a turn on Default sends
 *  no `params.model`, so it runs on its workflow's own `params.model`, which
 *  only strut knows. Its lock is the conversation's (`cacheModel`,
 *  `cacheMode`, `cacheExpiresAt`), as strut keeps it. */
export function selectedModelName(pick: string): string {
  return pickedAgent(pick) ? "" : pick;
}

/** Prompt cache policy for a canonical model name from `llm/models`, or
 *  undefined when the catalog has not loaded or omits `cache`. */
export function modelCachePolicy(model: string, catalog: ModelCatalog | undefined): PromptCachePolicy | undefined {
  if (!model || !catalog) return undefined;
  return catalog.models.find((m) => m.name === model)?.cache;
}

// ── the composer's effort picker ───────────────────────────────────────────

/** The efforts a conversation may run at (strut's `CONVERSATION_EFFORTS`):
 *  how hard the model thinks before each call. Never `none`: the default
 *  models cannot turn thinking off. */
export const EFFORTS: ReadonlyArray<{ value: string; name: string }> = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "Extra high" },
];
/** A new conversation's, and the one a conversation from before efforts runs at. */
export const DEFAULT_EFFORT = "medium";

/** A remembered effort pick, kept when it is still one of `EFFORTS`, else `DEFAULT_EFFORT`. */
export function validEffort(pick: unknown): string {
  return typeof pick === "string" && EFFORTS.some((e) => e.value === pick) ? pick : DEFAULT_EFFORT;
}

/** What effort the composer shows and sends:
 *  - a new chat (`draft`), a conversation with no turns yet (`turns === 0`),
 *    or a draft just sent before its view loads (`!loaded`): an explicit pick
 *    for this chat (`override`) if any, else the viewer's remembered default;
 *  - a started conversation locked to its held effort (`fixed`): what the
 *    conversation holds (`held`, else `DEFAULT_EFFORT` for one from before efforts);
 *  - an unlocked started conversation (`!fixed` — best-effort/no-cache model,
 *    model switched, or timed cache expired): an explicit pick for this chat
 *    (`override`), else what the conversation currently holds. */
export function turnEffort(
  remembered: unknown,
  opts: { draft: boolean; fixed: boolean; loaded: boolean; turns?: number; held?: string; override?: string | null },
): string {
  const fallback = validEffort(remembered);
  if (opts.draft || !opts.loaded || opts.turns === 0) return opts.override ? validEffort(opts.override) : fallback;
  const conv = opts.held ? validEffort(opts.held) : DEFAULT_EFFORT;
  if (opts.fixed) return conv;
  return opts.override ? validEffort(opts.override) : conv;
}

/** Why the effort control is locked. */
export type EffortLockReason = "loading" | "running" | "cache";

export interface EffortControlState {
  locked: boolean;
  lockReason?: EffortLockReason;
  /** Active timed-cache expiry to count down in the tooltip; set only when
   *  locked by a live warm cache for the currently selected model. */
  cacheExpiresAt?: string;
  /** Selected model's cache mode, used for the unlocked tooltip copy. */
  cacheMode?: PromptCacheMode;
}

/** Resolve the Effort chip's lock state, active countdown, and cache mode from
 *  the conversation state and the composer's currently selected model
 *  (`selectedModel`, `""` for Default, which then follows the conversation's
 *  own cache, and `cacheMode`, that model's or on Default the conversation's):
 *  - Draft or 0-turn conversations: unlocked.
 *  - Loading (`!loaded`) or in-flight turn (`running`): locked with no countdown.
 *  - Warm guaranteed timed cache (`cacheExpiresAt` in the future, selected
 *    model is timed, and matches `cacheModel` or legacy record without
 *    `cacheModel`): locked with live countdown.
 *  - Best-effort (`implicit`), no-cache (`none`), expired timed cache, or
 *    switched to a different model: unlocked with no countdown. */
export function resolveEffortState(opts: {
  draft: boolean;
  loaded: boolean;
  turns?: number;
  running?: boolean;
  cacheModel?: string;
  cacheExpiresAt?: string;
  cacheExpired?: boolean;
  selectedModel?: string;
  cacheMode?: PromptCacheMode;
}): EffortControlState {
  const cacheMode = opts.cacheMode;
  if (opts.draft) return { locked: false, ...(cacheMode ? { cacheMode } : {}) };
  if (!opts.loaded) return { locked: true, lockReason: "loading", ...(cacheMode ? { cacheMode } : {}) };
  if (opts.turns === 0) return { locked: false, ...(cacheMode ? { cacheMode } : {}) };
  if (opts.running) return { locked: true, lockReason: "running", ...(cacheMode ? { cacheMode } : {}) };

  const hasWarmExpiry = !!opts.cacheExpiresAt && !Number.isNaN(Date.parse(opts.cacheExpiresAt)) && !opts.cacheExpired;
  const isTimedModel = cacheMode !== "implicit" && cacheMode !== "none";
  const sameModel = !opts.selectedModel || !opts.cacheModel || opts.selectedModel === opts.cacheModel;

  if (hasWarmExpiry && isTimedModel && sameModel) {
    return {
      locked: true,
      lockReason: "cache",
      cacheExpiresAt: opts.cacheExpiresAt,
      ...(cacheMode ? { cacheMode } : {}),
    };
  }
  return { locked: false, ...(cacheMode ? { cacheMode } : {}) };
}

/** Has the conversation's prompt cache run out (its `cacheExpiresAt`) by
 *  `now`? Never for one that keeps none. */
export function cacheExpired(expiresAt: string | undefined, now: number): boolean {
  const at = expiresAt ? Date.parse(expiresAt) : NaN;
  return !Number.isNaN(at) && at <= now;
}

/** What is left of the prompt cache, as a countdown: "42:07", "1:00:00", or
 *  undefined once it has run out or when none is set. */
export function cacheCountdown(expiresAt: string | undefined, now: number): string | undefined {
  if (!expiresAt) return undefined;
  const left = Math.ceil((Date.parse(expiresAt) - now) / 1000);
  if (!(left > 0)) return undefined;
  const h = Math.floor(left / 3600);
  const m = Math.floor((left % 3600) / 60);
  const s = String(left % 60).padStart(2, "0");
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${s}`;
}

/** Tooltip for the locked effort chip: explains why effort is held and, while
 *  locked by a live timed prompt cache, counts down to when it opens. */
export function effortLockedTooltip(expiresAt: string | undefined, now: number, reason: EffortLockReason = "cache"): string {
  if (reason === "running") return "Effort is held while this turn is running";
  if (reason === "loading") return "Effort is held while the conversation loads";
  const left = cacheCountdown(expiresAt, now);
  return left
    ? `Effort is held while the prompt cache is warm (expires in ${left})`
    : "Effort is held while the conversation's prompt cache is warm";
}

/** Tooltip for the unlocked effort chip, tailored to the selected model's
 *  prompt cache behavior. */
export function effortUnlockedTooltip(mode: PromptCacheMode | undefined): string {
  if (mode === "timed") return "Effort: how hard Jamie thinks. Held while the prompt cache is warm.";
  if (mode === "implicit") return "Effort: how hard Jamie thinks. Changing effort mid-chat clears the prompt cache.";
  return "Effort: how hard Jamie thinks.";
}

/** Where a host's conversation is continued, as a person reads it: a Sphinx
 *  tribe for the Sphinx daemon's, else the host's name. */
export function hostPlace(host: string): string {
  return host === "sphinx" ? "a Sphinx tribe" : host;
}

/** An app as its chat's place: its name without its publisher's. */
export function appPlace(app: string): string {
  return app.slice(app.lastIndexOf("/") + 1);
}

/** Whether the list offers Connect: once `account/links` has answered, and
 *  unless it says the host links Peel in its own settings
 *  (`"jamieConnect": false`). Nothing before the answer, so the icon never
 *  shows and then goes. */
export function offersConnect(answer: Pick<AccountLinks, "jamieConnect"> | undefined): boolean {
  return answer !== undefined && answer.jamieConnect !== false;
}

/** Whether pressing Enter in the composer sends the message (desktop) or
 *  inserts a newline (Shift+Enter, IME composition, or a coarse-pointer /
 *  touch device where the person taps Send). */
export function enterSends(e: { key: string; shiftKey: boolean; isComposing?: boolean }, touch: boolean): boolean {
  return e.key === "Enter" && !e.shiftKey && !e.isComposing && !touch;
}

/** The textarea's `enterKeyHint`: "enter" on touch screens so mobile keyboards
 *  label the Return key for a newline, "send" on desktop where Enter sends. */
export function composerEnterKeyHint(touch: boolean): "enter" | "send" {
  return touch ? "enter" : "send";
}
