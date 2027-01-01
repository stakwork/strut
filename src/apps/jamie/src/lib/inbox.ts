// Pure helpers for Jamie's New chat screen and "For you" inbox (tested by
// src/apps/jamie.test.ts): time-of-day greeting with Peel fallback, assembling
// actionable items from existing strut steps, and triage navigation helpers.
import { artifactKind } from "@strut/kit/folds";
import { cardWord, servedFile } from "./artifacts";
import { canMerge, checksLine, mergeBlock, prKey, type PrStatus } from "./pr";
import { stepLabel } from "./proposals";
import { relativeTime } from "./time";
import type { ConversationDeliverable, ConversationListItem, ConversationPr, Proposal, ProposalBrief } from "./types";

export const NEW_CHAT_PLACEHOLDER = "Ask Jamie to build, check, or explain something";
export const REPLY_PLACEHOLDER = "Reply to Jamie";
export const FOR_YOU_INITIAL_CAP = 3;

const RAW_ACTOR_RE = /^(?:owner|secp:.*|sphinx:.*|[0-9a-f]{16,}|.+-[0-9a-f]{12,})$/i;

/** First name from a stored display name (`people/names`), or undefined for
 *  absent values, Peel's `owner` placeholder, or raw actor IDs. */
export function firstNameOf(displayName: string | undefined): string | undefined {
  const cleaned = displayName?.trim();
  if (!cleaned || RAW_ACTOR_RE.test(cleaned)) return undefined;
  const first = cleaned.split(/\s+/)[0] ?? "";
  return first && !RAW_ACTOR_RE.test(first) ? first : undefined;
}

export function timeOfDayGreeting(now: Date, timeZone?: string): "Good morning" | "Good afternoon" | "Good evening" {
  const zone = timeZone?.trim();
  const hourOf = (tz?: string) => {
    const parts = new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", ...(tz ? { timeZone: tz } : {}) }).formatToParts(now);
    const val = Number(parts.find((p) => p.type === "hour")?.value ?? now.getHours());
    return Number.isFinite(val) ? val % 24 : now.getHours();
  };
  let h: number;
  try {
    h = hourOf(zone || undefined);
  } catch {
    h = hourOf("UTC");
  }
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export function greetingParts(
  now: Date,
  displayName: string | undefined,
  timeZone?: string,
): { greeting: "Good morning" | "Good afternoon" | "Good evening"; name?: string } {
  const greeting = timeOfDayGreeting(now, timeZone);
  const name = firstNameOf(displayName);
  return name ? { greeting, name } : { greeting };
}

export function greetingLine(now: Date, displayName: string | undefined, timeZone?: string): string {
  const { greeting, name } = greetingParts(now, displayName, timeZone);
  return name ? `${greeting} ${name}` : greeting;
}

// ── "For you" inbox items ──────────────────────────────────────────────────

export type ForYouKind = "approval" | "deliverable" | "pr" | "question";
export type DeliverableVisualKind = "html" | "image" | "walkthrough" | "video" | "audio" | "table" | "app" | "document";

export interface ForYouApproval {
  id: string;
  kind: "approval";
  proposal: ProposalBrief;
  title: string;
  subtitle: string;
  session?: string;
  job?: string;
  at: string;
}

export interface ForYouDeliverable {
  id: string;
  kind: "deliverable";
  session: string;
  job?: string;
  deliverable: ConversationDeliverable;
  visualKind: DeliverableVisualKind;
  kindLabel: string;
  title: string;
  subtitle: string;
  at: string;
}

export interface ForYouPr {
  id: string;
  kind: "pr";
  session: string;
  job: string;
  pr: ConversationPr;
  status?: PrStatus;
  title: string;
  repoRef: string;
  detail: string;
  mergeable: boolean;
  at: string;
}

export interface ForYouQuestion {
  id: string;
  kind: "question";
  session: string;
  job?: string;
  source: string;
  title: string;
  subtitle: string;
  secret?: string;
  at: string;
}

export type ForYouItem = ForYouApproval | ForYouDeliverable | ForYouPr | ForYouQuestion;

const KIND_ORDER: Record<ForYouKind, number> = { approval: 0, question: 1, deliverable: 2, pr: 3 };

export function deliverableVisualKind(d: ConversationDeliverable): DeliverableVisualKind {
  if (d.app?.name || d.kind === "app") return "app";
  const path = d.path ?? (d.url ? servedFile(d.url)?.rel : undefined) ?? "";
  const inferred = artifactKind(path);
  const k = d.kind && d.kind !== "url" ? d.kind : (inferred ?? "");
  if (k === "walkthrough" || inferred === "walkthrough") return "walkthrough";
  if (k === "image" || inferred === "image") return "image";
  if (k === "video" || inferred === "video") return "video";
  if (k === "audio" || inferred === "audio") return "audio";
  if (k === "table" || k === "sheet" || /\.(csv|tsv)$/i.test(path)) return "table";
  if (k === "html" || inferred === "html") return "html";
  return "document";
}

function deliverableKindLabel(d: ConversationDeliverable): string {
  if (d.label) return d.label;
  if (d.kind === "html") return "HTML page";
  if (d.kind === "markdown") return "Document";
  if (d.kind === "walkthrough") return "Walkthrough";
  if (d.kind === "image") return "Screenshot";
  if (d.kind === "prd") return "Requirements";
  if (d.kind === "action_required") return "Action required";
  if (d.kind === "captcha") return "Verification";
  const w = cardWord({ kind: d.kind }, d.path ?? d.url ?? "");
  return w ? w[0]!.toUpperCase() + w.slice(1) : "File";
}

export function forYouRowTag(item: ForYouItem): string {
  if (item.kind === "pr") return "Pull request";
  if (item.kind === "approval") return "Approval";
  if (item.kind === "question") return "Question";
  return item.kindLabel;
}

export function forYouSourceLabel(
  item: ForYouItem,
  conversations: readonly ConversationListItem[],
  now: number,
  timeZone?: string,
): string {
  const rel = relativeTime(item.at, now, { timeZone });
  const conv = item.session ? conversations.find((c) => c.id === item.session) : undefined;
  const from =
    item.kind === "pr"
      ? item.repoRef
      : item.kind === "question"
        ? item.source
        : conv?.title ?? (item.kind === "approval" ? stepLabel(item.proposal.step) : item.kindLabel);
  const trimmed = from.length > 52 ? `${from.slice(0, 51)}…` : from;
  return rel ? `${trimmed} · ${rel}` : trimmed;
}

export function nextTriageSelection(pendingIds: readonly string[], actedId: string): string | null {
  const idx = pendingIds.indexOf(actedId);
  const remaining = pendingIds.filter((id) => id !== actedId);
  if (remaining.length === 0) return null;
  return remaining[idx < 0 ? 0 : Math.min(idx, remaining.length - 1)] ?? null;
}

export function prRowDetail(status: PrStatus | undefined, reportedState?: string): { detail: string; mergeable: boolean } {
  if (!status) return { detail: reportedState === "draft" ? "Draft" : "Open pull request", mergeable: false };
  if (status.state === "draft") return { detail: "Draft", mergeable: false };
  const block = mergeBlock(status);
  if (!block && canMerge(status)) {
    const detail = status.counts.total > 0 && status.counts.passed === status.counts.total
      ? "All checks passing"
      : checksLine(status.counts) || "Ready to merge";
    return { detail, mergeable: true };
  }
  if (block === "Checks running" || block === "Checks failed") return { detail: checksLine(status.counts) || block, mergeable: false };
  return { detail: block ?? "Open pull request", mergeable: false };
}

/** Keep only temporarily suppressed item IDs that are still present in the
 *  current server-backed set. Once the server reflects an acted-on item leaving
 *  the list (e.g. a PR's job starts running, a proposal is decided, or a
 *  deliverable is marked seen), local suppression clears so it can reappear
 *  automatically when it becomes actionable again. */
export function pruneSuppressed(
  suppressed: ReadonlySet<string>,
  presentIds: ReadonlySet<string>,
): ReadonlySet<string> {
  if (suppressed.size === 0) return suppressed;
  let changed = false;
  const next = new Set<string>();
  for (const id of suppressed) {
    if (presentIds.has(id)) next.add(id);
    else changed = true;
  }
  return changed ? next : suppressed;
}

/** Conversations excluded from the viewer's "For you" inbox: archived chats,
 *  unopened team-shared chats, and shared chats started by someone else. */
function skipConversation(c: ConversationListItem, viewer?: string): boolean {
  return Boolean(c.archived || c.team || (c.startedBy && viewer && c.startedBy !== viewer));
}

export function candidateInboxPrs(conversations: readonly ConversationListItem[] | undefined, viewer?: string): ConversationPr[] {
  if (!conversations?.length) return [];
  const out: ConversationPr[] = [];
  const seen = new Set<string>();
  for (const c of conversations) {
    if (skipConversation(c, viewer) || c.running) continue;
    for (const j of c.jobs ?? []) {
      if (j.running) continue;
      for (const p of j.prs ?? []) {
        if (p.state === "merged" || p.state === "closed") continue;
        const k = prKey(p);
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(p);
      }
    }
  }
  return out;
}

/** Build a `ProposalBrief` from a full `proposal/get` record (used when deep-linking
 *  directly to a proposal that is not in the viewer's pending list). */
export function proposalBriefFromRecord(p: Proposal): ProposalBrief {
  const session = p.session ?? p.by?.conversation ?? p.by?.session;
  const job = p.job ?? p.by?.job;
  return {
    id: p.id,
    step: p.step,
    title: p.title,
    ...(p.summary ? { summary: p.summary } : {}),
    ...(p.card ? { card: p.card } : {}),
    ...(p.approver ? { approver: p.approver } : {}),
    status: p.status,
    url: p.url ?? `/proposals/${encodeURIComponent(p.id)}`,
    ...(p.rationale ? { rationale: p.rationale } : {}),
    createdAt: p.createdAt,
    ...(p.decision?.at ? { decidedAt: p.decision.at } : {}),
    ...(p.replacedBy ? { replacedBy: p.replacedBy } : {}),
    ...(session ? { session } : {}),
    ...(job ? { job } : {}),
  };
}

/** Build a single `ForYouApproval` item from a `ProposalBrief`. */
export function approvalForYouItem(p: ProposalBrief, now: number, timeZone?: string): ForYouApproval {
  const rel = relativeTime(p.createdAt, now, { timeZone });
  const when = rel ? (rel === "Just now" ? "Proposed just now" : `Proposed ${rel}`) : undefined;
  return {
    id: `approval:${p.id}`,
    kind: "approval",
    proposal: p,
    title: p.card?.title || p.title,
    subtitle: [p.card?.summary || p.summary || stepLabel(p.step), when].filter(Boolean).join(" · "),
    ...(p.session ? { session: p.session } : {}),
    ...(p.job ? { job: p.job } : {}),
    at: p.createdAt,
  };
}

/** Build the deduplicated, prioritized "For you" action list from pending
 *  proposals and conversation summaries (never a generic recent-chats list). */
export function buildForYouItems(opts: {
  proposals?: readonly ProposalBrief[];
  conversations?: readonly ConversationListItem[];
  prStatuses?: ReadonlyMap<string, PrStatus | undefined>;
  viewer?: string;
  now: number;
  timeZone?: string;
}): ForYouItem[] {
  const items: ForYouItem[] = [];
  const { now, timeZone, viewer } = opts;

  for (const p of opts.proposals ?? []) {
    if (p.status !== "pending" || p.replacedBy) continue;
    items.push(approvalForYouItem(p, now, timeZone));
  }

  const seenPrs = new Set<string>();
  for (const c of opts.conversations ?? []) {
    if (skipConversation(c, viewer)) continue;
    const runningJobs = new Set((c.jobs ?? []).filter((j) => j.running).map((j) => j.job));

    if (!c.host && !c.running && c.asking && !(c.asking.job && runningJobs.has(c.asking.job))) {
      const source = c.asking.jobTitle || c.title || "Chat";
      items.push({
        id: `question:${c.id}:${c.asking.at}`,
        kind: "question",
        session: c.id,
        ...(c.asking.job ? { job: c.asking.job } : {}),
        source,
        title: c.asking.text,
        subtitle: c.asking.secret ? `${source} · Needs secret ${c.asking.secret}` : `${source} · Waiting on your answer`,
        ...(c.asking.secret ? { secret: c.asking.secret } : {}),
        at: c.asking.at,
      });
    }

    if (!c.host && !c.running && c.deliverable && c.unread && !(c.deliverable.job && runningJobs.has(c.deliverable.job))) {
      const d = c.deliverable;
      if (!c.seenAt || d.at >= c.seenAt || d.kind === "prd" || d.kind === "action_required" || d.kind === "captcha") {
        const kindLabel = deliverableKindLabel(d);
        const hint =
          d.kind === "prd"
            ? "Ready for review"
            : d.kind === "action_required"
              ? "Action required"
              : d.kind === "captcha"
                ? "Waiting on verification"
                : "Ready to review";
        items.push({
          id: `deliverable:${c.id}:${d.id}`,
          kind: "deliverable",
          session: c.id,
          ...(d.job ? { job: d.job } : {}),
          deliverable: d,
          visualKind: deliverableVisualKind(d),
          kindLabel,
          title: d.title,
          subtitle: `${kindLabel} · ${hint}`,
          at: d.at,
        });
      }
    }

    if (!c.running) {
      for (const j of c.jobs ?? []) {
        if (j.running) continue;
        for (const p of j.prs ?? []) {
          const k = prKey(p);
          if (seenPrs.has(k)) continue;
          seenPrs.add(k);
          const live = opts.prStatuses?.get(k);
          if (!live || (live.state !== "open" && live.state !== "draft")) continue;
          const { detail, mergeable } = prRowDetail(live, p.state);
          items.push({
            id: `pr:${k}`,
            kind: "pr",
            session: c.id,
            job: j.job,
            pr: p,
            status: live,
            title: live.title || p.title || "Pull request",
            repoRef: `${p.repo}#${p.number}`,
            detail,
            mergeable,
            at: c.updatedAt,
          });
        }
      }
    }
  }

  return items.sort((a, b) => b.at.localeCompare(a.at) || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.id.localeCompare(b.id));
}
