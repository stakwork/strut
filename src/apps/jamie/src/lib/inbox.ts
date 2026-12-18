// Pure helpers for Jamie's redesigned New chat screen and "For you" inbox
// (tested by src/apps/jamie.test.ts): time-of-day greeting with Peel fallback,
// assembling actionable items (approvals, deliverables, open PRs, paused
// questions) from existing strut steps, and split-pane triage helpers. Nothing
// here imports React.

import { artifactKind, peerArtifactPath } from "@strut/kit/folds";
import { appLink, artifactLink, cardWord, servedFile } from "./artifacts";
import { canMerge, checksLine, mergeBlock, prKey, type PrStatus } from "./pr";
import { stepLabel } from "./proposals";
import { relativeTime } from "./time";
import type { ConversationDeliverable, ConversationListItem, ConversationPr, ProposalBrief } from "./types";

export const NEW_CHAT_PLACEHOLDER = "Ask Jamie to build, check, or explain something";
export const REPLY_PLACEHOLDER = "Reply to Jamie";
/** Items shown in "For you" before "Show N more". */
export const FOR_YOU_INITIAL_CAP = 3;

/** Reject generic local placeholders (`owner`) and raw actor identifiers so a
 *  greeting falls back cleanly to a plain time-of-day line. */
const RAW_ACTOR_RE = /^(?:owner|secp:.*|sphinx:.*|[0-9a-f]{16,}|.+-[0-9a-f]{12,})$/i;

/** First name from a stored display name (`people/names`), or undefined when
 *  absent or looking like `owner` / a raw actor ID. */
export function firstNameOf(displayName: string | undefined): string | undefined {
  const cleaned = displayName?.trim();
  if (!cleaned || RAW_ACTOR_RE.test(cleaned)) return undefined;
  const first = cleaned.split(/\s+/)[0] ?? "";
  if (!first || RAW_ACTOR_RE.test(first)) return undefined;
  return first;
}

/** Local hour (0–23) in `timeZone` (or runtime local zone), falling back to UTC. */
function localHour(now: Date, timeZone?: string): number {
  const zone = timeZone?.trim();
  const read = (tz?: string) => {
    const parts = new Intl.DateTimeFormat("en-GB", {
      hour: "numeric",
      hourCycle: "h23",
      ...(tz ? { timeZone: tz } : {}),
    }).formatToParts(now);
    const val = Number(parts.find((p) => p.type === "hour")?.value ?? now.getHours());
    return Number.isFinite(val) ? val % 24 : now.getHours();
  };
  if (!zone) return read();
  try {
    return read(zone);
  } catch {
    return read("UTC");
  }
}

export function timeOfDayGreeting(now: Date, timeZone?: string): "Good morning" | "Good afternoon" | "Good evening" {
  const h = localHour(now, timeZone);
  if (h < 12) return "Good morning";
  if (h < 18) return "Good afternoon";
  return "Good evening";
}

/** Split greeting heading so the viewer's first name can render subtly muted
 *  beside the time-of-day greeting (`Good morning Tom`), or omitted when absent. */
export function greetingParts(
  now: Date,
  displayName: string | undefined,
  timeZone?: string,
): { greeting: "Good morning" | "Good afternoon" | "Good evening"; name?: string } {
  const greeting = timeOfDayGreeting(now, timeZone);
  const name = firstNameOf(displayName);
  return name ? { greeting, name } : { greeting };
}

/** Greeting heading for Jamie's empty New chat screen: personalized with the
 *  viewer's first name when stored, or plain time-of-day when absent. */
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
  openHref?: string;
  external?: boolean;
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

const KIND_ORDER: Record<ForYouKind, number> = {
  approval: 0,
  question: 1,
  deliverable: 2,
  pr: 3,
};

/** Direct host href for opening a ready deliverable, or undefined when it
 *  belongs inline inside its conversation thread (e.g. a Requirements card). */
export function deliverableOpenTarget(d: ConversationDeliverable): { href: string; external: boolean } | undefined {
  if (d.kind === "prd" || d.kind === "captcha") return undefined;
  if (d.app?.name) {
    const base = d.peer ? `@${d.peer}/${d.app.name}` : d.app.version ? `${d.app.name}@${d.app.version}` : d.app.name;
    return { href: appLink(base, d.app.input), external: false };
  }
  if (d.peer) {
    const through = peerArtifactPath({ peer: d.peer, ...(d.via ? { via: d.via } : {}), ...(d.job ? { job: d.job } : {}), ...(d.path ? { path: d.path } : {}) });
    if (through) return { href: artifactLink(through, d.title), external: false };
    if (d.url && /^https?:\/\//i.test(d.url)) return { href: d.url, external: true };
    return undefined;
  }
  if (!d.url) return undefined;
  if (/^https?:\/\//i.test(d.url)) return { href: d.url, external: true };
  if (servedFile(d.url)) {
    const servedPath = d.url.split(/[?#]/, 1)[0]!;
    return { href: artifactLink(servedPath, d.title), external: false };
  }
  return undefined;
}

/** Link that asks the host to open a deliverable in a new browser tab. */
export function deliverableTabHref(openHref: string | undefined, external?: boolean): string | undefined {
  if (!openHref) return undefined;
  if (external) return openHref;
  return `${openHref}${openHref.includes("?") ? "&" : "?"}open=tab`;
}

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

export function deliverableKindLabel(d: ConversationDeliverable): string {
  if (d.label) return d.label;
  switch (d.kind) {
    case "html":
      return "HTML page";
    case "markdown":
      return "Document";
    case "walkthrough":
      return "Walkthrough";
    case "image":
      return "Screenshot";
    case "video":
      return "Video";
    case "prd":
      return "Requirements";
    case "captcha":
      return "Verification";
    default: {
      const w = cardWord({ kind: d.kind }, d.path ?? d.url ?? "");
      return w ? w[0]!.toUpperCase() + w.slice(1) : "File";
    }
  }
}

/** Label for opening a pull request externally in a new tab. */
export function prExternalLabel(url: string): string {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "github.com" || host.endsWith(".github.com")) return "Open on GitHub";
    if (host === "gitlab.com" || host.endsWith(".gitlab.com")) return "Open on GitLab";
  } catch {
    // fall through
  }
  return "Open pull request";
}

/** Short plain-English right-hand badge for resting "For you" rows. */
export function forYouRowTag(item: ForYouItem): string {
  switch (item.kind) {
    case "pr":
      return "Pull request";
    case "approval":
      return "Approval";
    case "question":
      return "Question";
    case "deliverable":
      return item.kindLabel;
  }
}

/** Top-bar source label inside the right-hand triage panel. */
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
        : conv?.title
          ? conv.title
          : item.kind === "approval"
            ? stepLabel(item.proposal.step)
            : item.kindLabel;
  const trimmed = from.length > 52 ? `${from.slice(0, 51)}…` : from;
  return rel ? `${trimmed} · ${rel}` : trimmed;
}

/** Next waiting item to auto-select after acting on `actedId` in triage mode. */
export function nextTriageSelection(pendingIds: readonly string[], actedId: string): string | null {
  const idx = pendingIds.indexOf(actedId);
  const remaining = pendingIds.filter((id) => id !== actedId);
  if (remaining.length === 0) return null;
  if (idx < 0) return remaining[0] ?? null;
  return remaining[Math.min(idx, remaining.length - 1)] ?? null;
}

/** True when a proposal code/text field carries unified diff lines (`+`/`-`/`@@`). */
export function isUnifiedDiffText(value: string): boolean {
  const lines = value.split("\n");
  if (lines.length < 2) return false;
  let hasAdd = false;
  let hasDel = false;
  let hasHunk = false;
  for (const l of lines) {
    if (l.startsWith("@@ ")) hasHunk = true;
    else if (l.startsWith("+") && !l.startsWith("+++")) hasAdd = true;
    else if (l.startsWith("-") && !l.startsWith("---")) hasDel = true;
  }
  return hasHunk || (hasAdd && hasDel);
}

/** Subtitle detail for an open PR row in "For you". */
export function prRowDetail(status: PrStatus | undefined, reportedState?: string): { detail: string; mergeable: boolean } {
  if (!status) {
    if (reportedState === "draft") return { detail: "Draft", mergeable: false };
    return { detail: "Open pull request", mergeable: false };
  }
  if (status.state === "draft") return { detail: "Draft", mergeable: false };
  const block = mergeBlock(status);
  if (!block && canMerge(status)) {
    if (status.counts.total > 0 && status.counts.passed === status.counts.total) {
      return { detail: "All checks passing", mergeable: true };
    }
    return { detail: checksLine(status.counts) || "Ready to merge", mergeable: true };
  }
  if (block === "Checks running" || block === "Checks failed") {
    return { detail: checksLine(status.counts) || block, mergeable: false };
  }
  return { detail: block ?? "Open pull request", mergeable: false };
}

/** Candidate PRs from open conversations to poll live status for. */
export function candidateInboxPrs(conversations: readonly ConversationListItem[] | undefined): ConversationPr[] {
  if (!conversations?.length) return [];
  const out: ConversationPr[] = [];
  const seen = new Set<string>();
  for (const c of conversations) {
    if (c.archived || c.team) continue;
    for (const j of c.jobs ?? []) {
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

/** Build the deduplicated, prioritized "For you" action list from pending
 *  proposals and conversation summaries. Returns only items awaiting the
 *  viewer's attention — never a generic recent-chats list. */
export function buildForYouItems(opts: {
  proposals?: readonly ProposalBrief[];
  conversations?: readonly ConversationListItem[];
  prStatuses?: ReadonlyMap<string, PrStatus | undefined>;
  now: number;
  timeZone?: string;
}): ForYouItem[] {
  const items: ForYouItem[] = [];
  const { now, timeZone } = opts;

  // 1. Pending approvals
  for (const p of opts.proposals ?? []) {
    if (p.status !== "pending" || p.replacedBy) continue;
    const title = p.card?.title || p.title;
    const lead = p.card?.summary || p.summary || stepLabel(p.step);
    const rel = relativeTime(p.createdAt, now, { timeZone });
    const when = rel ? (rel === "Just now" ? "Proposed just now" : `Proposed ${rel}`) : undefined;
    items.push({
      id: `approval:${p.id}`,
      kind: "approval",
      proposal: p,
      title,
      subtitle: [lead, when].filter(Boolean).join(" · "),
      ...(p.session ? { session: p.session } : {}),
      ...(p.job ? { job: p.job } : {}),
      at: p.createdAt,
    });
  }

  // 2. Conversations: paused questions, ready deliverables, open pull requests
  const seenPrs = new Set<string>();
  for (const c of opts.conversations ?? []) {
    if (c.archived || c.team) continue;

    // Paused question (chat or job waiting on user's answer)
    if (!c.host && !c.running && c.asking) {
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

    // Ready deliverable (unreviewed prototype, screenshot, walkthrough, report, app, or requirements)
    if (!c.host && !c.running && c.deliverable && c.unread) {
      const d = c.deliverable;
      const isFresh = !c.seenAt || d.at >= c.seenAt || d.kind === "prd" || d.kind === "captcha";
      if (isFresh) {
        const target = deliverableOpenTarget(d);
        const kindLabel = deliverableKindLabel(d);
        const visualKind = deliverableVisualKind(d);
        const actionHint = d.kind === "prd" ? "Ready for review" : d.kind === "captcha" ? "Waiting on verification" : "Ready to review";
        items.push({
          id: `deliverable:${c.id}:${d.id}`,
          kind: "deliverable",
          session: c.id,
          ...(d.job ? { job: d.job } : {}),
          deliverable: d,
          visualKind,
          kindLabel,
          title: d.title,
          subtitle: `${kindLabel} · ${actionHint}`,
          ...(target ? { openHref: target.href, external: target.external } : {}),
          at: d.at,
        });
      }
    }

    // Open pull requests
    for (const j of c.jobs ?? []) {
      for (const p of j.prs ?? []) {
        const k = prKey(p);
        if (seenPrs.has(k)) continue;
        seenPrs.add(k);
        const live = opts.prStatuses?.get(k);
        const state = live?.state ?? p.state;
        if (state === "merged" || state === "closed") continue;
        const { detail, mergeable } = prRowDetail(live, p.state);
        items.push({
          id: `pr:${k}`,
          kind: "pr",
          session: c.id,
          job: j.job,
          pr: p,
          ...(live ? { status: live } : {}),
          title: live?.title || p.title || "Pull request",
          repoRef: `${p.repo}#${p.number}`,
          detail,
          mergeable,
          at: c.updatedAt,
        });
      }
    }
  }

  return items.sort((a, b) => {
    const cmp = b.at.localeCompare(a.at);
    if (cmp !== 0) return cmp;
    const ko = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (ko !== 0) return ko;
    return a.id.localeCompare(b.id);
  });
}
