// The chat list (Hive's `ControlPanelList`): one row per conversation, its
// title, under its day; search, show more, the archived ones folded at the
// end. A row's menu renames (inline) and archives or restores; an unread one
// is bold with a dot, a running one pulses, and its pull requests are
// counted. Under it its jobs — the newest, the rest behind "N more" — each
// with a pulse while it runs and its pull requests; a click opens the
// conversation at that job's card. Share puts a conversation in everyone's
// list ("Shared"): anyone can read it and reply, as themselves; opening it
// makes it theirs. It copies the chat's link too, and a shared row's menu
// copies it again (./Share). A tribe's conversation is marked with a #. Connect, in the
// header, links the viewer's Sphinx account, where the page offers it. An ADMIN also gets Everyone,
// folded at the end (plans/jamie-app.md §2.3): every conversation on this
// server, whoever's, each with whose it is, searched with the rest; one
// that is not theirs opens as a reader. On one person's strut (the list's
// `solo`, STRUT_SOLO) there is nobody to share with: no Share, no Everyone.
import { useEffect, useRef, useState, type MouseEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Bot, ChevronDown, ChevronRight, ExternalLink, GitPullRequest, Hash, Link2, MoreHorizontal, PanelLeftClose, Pencil, RefreshCw, Search, SquarePen, UserX, Users, X } from "lucide-react";
import { useHost } from "@strut/kit";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";
import { groupByDay, hostPlace, ownerLabel, readsAsAdmin } from "../lib/chat";
import { prFreshnessLabel, prGroupCheckedAt, prHoverItems, prIconColor, prKey, prPill, prRefetchInterval, prShouldAutoRefresh, prSummaryState, type PrStatus } from "../lib/pr";
import { actorDisplayName, formatExactDateTime, relativeTime, relativeTimeLong } from "../lib/time";
import type { ConversationJob, ConversationListItem, ConversationPr } from "../lib/types";
import { PAGE, useConversationList, useNow, useUpdateConversation } from "../hooks";
import { useViewer } from "../viewer";
import { IconButton, Notice, Pill, RenameInput, errorText } from "./bits";
import { PR_STALE_MS, usePullRequestStatuses, type PrStatusEntry } from "./PullRequestCard";
import { useShareChat } from "./Share";
import { Timestamp } from "./Timestamp";

export interface ChatListProps {
  active: string | null;
  /** Open a conversation; `job`: at that job's card; `asReader`: an admin
   *  reading someone else's, from Everyone. */
  onOpen: (id: string, job?: string, asReader?: boolean) => void;
  onNewChat: () => void;
  onHide?: () => void;
  /** Open Connect: the viewer's linked accounts. None: no Connect icon (the
   *  host links Peel in its own settings, or `account/links` has not
   *  answered yet). */
  onConnect?: () => void;
}

export function ChatList({ active, onOpen, onNewChat, onHide, onConnect }: ChatListProps) {
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const open = useConversationList({ q: query, limit });
  const archived = useConversationList({ archived: true, q: query, limit: 50, enabled: archivedOpen });
  const archivedCount = useConversationList({ archived: true, limit: 1, enabled: !archivedOpen });
  const viewer = useViewer();
  const { timeZone } = useHost();
  const now = useNow();
  const qc = useQueryClient();
  // On tab return, refresh already-checked live PRs in the shared cache
  // (e.g. hovered sidebar PRs or previously opened PRs) without waking
  // untouched historical sidebar rows or re-checking settled/unreadable PRs.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      const matches = qc.getQueryCache().findAll({
        queryKey: ["jamie", "pr"],
        predicate: (q) => {
          if (q.getObserversCount() === 0) return false;
          if (q.state.dataUpdatedAt <= 0 && q.state.errorUpdatedAt <= 0) return false;
          if (q.state.fetchStatus === "fetching") return false;
          return prRefetchInterval(q.state as { data?: PrStatus; error: unknown }, 1) !== false;
        },
      });
      for (const q of matches) {
        void q.fetch(undefined, { cancelRefetch: false }).catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [qc]);
  // One person's strut (the list says so): nobody to share with, nobody
  // else's to read.
  const solo = !!open.data?.solo;
  // Everyone: an admin's alone (the list says who is one).
  const admin = !!open.data?.admin && !solo;
  const [everyoneOpen, setEveryoneOpen] = useState(false);
  const [everyoneLimit, setEveryoneLimit] = useState(PAGE);
  const everyone = useConversationList({ everyone: true, q: query, limit: everyoneLimit, enabled: admin && everyoneOpen });
  const update = useUpdateConversation();
  const share = useShareChat();
  const rows = open.data?.conversations ?? [];
  // Shared by someone else, not opened yet: a group of their own, first.
  const team = rows.filter((r) => r.team);
  const groups = groupByDay(rows.filter((r) => !r.team), new Date(now));
  const closeSearch = () => {
    setQuery("");
    setSearching(false);
  };
  const hasArchived = archivedOpen ? (archived.data?.conversations.length ?? 0) > 0 : (archivedCount.data?.conversations.length ?? 0) > 0;

  return (
    <section aria-label="Chats" className="flex h-full flex-col bg-background">
      <div className="flex h-11 shrink-0 items-center gap-1 border-b pl-3 pr-2">
        {searching ? (
          <>
            <Search className="size-3.5 shrink-0 text-muted-foreground" />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onBlur={() => !query && setSearching(false)}
              onKeyDown={(e) => e.key === "Escape" && closeSearch()}
              placeholder="Search chats"
              aria-label="Search chats"
              className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground md:text-sm"
            />
            <IconButton label="Clear search" onClick={closeSearch}>
              <X />
            </IconButton>
          </>
        ) : (
          <>
            <h2 className="text-sm font-medium">Chats</h2>
            <div className="ml-auto flex items-center">
              <IconButton label="Search chats" onClick={() => setSearching(true)}>
                <Search />
              </IconButton>
              {onConnect && (
                <IconButton label="Connect your Sphinx account" onClick={onConnect}>
                  <Link2 />
                </IconButton>
              )}
              <IconButton label="New chat" onClick={onNewChat}>
                <SquarePen />
              </IconButton>
              {onHide && (
                <IconButton label="Hide chats" onClick={onHide}>
                  <PanelLeftClose />
                </IconButton>
              )}
            </div>
          </>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4" data-testid="chat-list">
        {open.isError && <Notice tone="error">{errorText(open.error)}</Notice>}
        {team.length > 0 && (
          <Group label="Shared">
            {team.map((item) => (
              <Row
                key={item.id}
                item={item}
                active={item.id === active}
                now={now}
                timeZone={timeZone}
                viewer={viewer}
                onOpen={(job) => onOpen(item.id, job)}
                onRename={(title) => update.mutate({ session: item.id, title })}
                {...(solo ? {} : { share })}
                action={{ label: "Archive", Icon: Archive, run: () => update.mutate({ session: item.id, archived: true }) }}
              />
            ))}
          </Group>
        )}
        {groups.length === 0 && team.length === 0 && !open.isError && (
          <div className="px-2 py-6 text-sm text-muted-foreground">{open.isPending ? "Loading…" : query ? "No chats match." : hasArchived ? "No open chats." : "No chats yet."}</div>
        )}
        {groups.map((g) => (
          <Group key={g.key} label={g.label}>
            {g.items.map((item) => (
              <Row
                key={item.id}
                item={item}
                active={item.id === active}
                now={now}
                timeZone={timeZone}
                viewer={viewer}
                onOpen={(job) => onOpen(item.id, job)}
                onRename={(title) => update.mutate({ session: item.id, title })}
                {...(solo ? {} : { share })}
                action={{ label: "Archive", Icon: Archive, run: () => update.mutate({ session: item.id, archived: true }) }}
              />
            ))}
          </Group>
        ))}
        {open.data?.next && !query && (
          <button type="button" onClick={() => setLimit((l) => l + PAGE)} className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:text-foreground">
            Show more
          </button>
        )}
        {(hasArchived || archivedOpen) && (
          <Group label="Archived" expanded={archivedOpen} onToggle={() => setArchivedOpen((o) => !o)}>
            {(archived.data?.conversations ?? []).map((item) => (
              <Row
                key={item.id}
                item={item}
                active={item.id === active}
                now={now}
                timeZone={timeZone}
                viewer={viewer}
                onOpen={(job) => onOpen(item.id, job)}
                onRename={(title) => update.mutate({ session: item.id, title })}
                {...(solo ? {} : { share })}
                action={{ label: "Restore", Icon: ArchiveRestore, run: () => update.mutate({ session: item.id, archived: false }) }}
              />
            ))}
          </Group>
        )}
        {admin && (
          <Group label="Everyone" expanded={everyoneOpen} onToggle={() => setEveryoneOpen((o) => !o)}>
            <div data-testid="everyone">
              {everyone.isError && <Notice tone="error">{errorText(everyone.error)}</Notice>}
              {(everyone.data?.conversations ?? []).map((item) => (
                <EveryoneRow key={item.id} item={item} active={item.id === active} now={now} timeZone={timeZone} onOpen={() => onOpen(item.id, undefined, readsAsAdmin(item, viewer))} />
              ))}
              {everyone.data?.conversations.length === 0 && <div className="px-2 py-2 text-sm text-muted-foreground">{query ? "No chats match." : "No chats yet."}</div>}
              {everyone.data?.next && (
                <button type="button" onClick={() => setEveryoneLimit((l) => l + PAGE)} className="mt-1 w-full rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:text-foreground">
                  Show more
                </button>
              )}
            </div>
          </Group>
        )}
        {update.isError && <Notice tone="error">{errorText(update.error)}</Notice>}
        {share.update.isError && <Notice tone="error">{errorText(share.update.error)}</Notice>}
        {share.copied && <Notice>Link copied.</Notice>}
      </div>
    </section>
  );
}

function Group({ label, expanded, onToggle, children }: { label: string; expanded?: boolean; onToggle?: () => void; children: React.ReactNode }) {
  const [own, setOwn] = useState(true);
  const open = expanded ?? own;
  return (
    <section className="pt-3">
      <button
        type="button"
        onClick={onToggle ?? (() => setOwn((o) => !o))}
        aria-expanded={open}
        className="group flex items-center gap-1 px-2 pb-1 text-xs text-muted-foreground hover:text-foreground"
      >
        {label}
        {open ? <ChevronDown className="size-3 opacity-0 transition-opacity group-hover:opacity-100" /> : <ChevronRight className="size-3" />}
      </button>
      {open && children}
    </section>
  );
}

function Row({
  item,
  active,
  now,
  timeZone,
  viewer,
  onOpen,
  onRename,
  share,
  action,
}: {
  item: ConversationListItem;
  active: boolean;
  now: number;
  timeZone?: string;
  viewer?: string;
  onOpen: (job?: string) => void;
  onRename: (title: string) => void;
  /** Sharing, where there is someone to share with: none on a solo strut. */
  share?: ReturnType<typeof useShareChat>;
  action: { label: string; Icon: typeof Archive; run: () => void };
}) {
  const [editing, setEditing] = useState(false);
  // The menu hands focus back to its trigger on close, which would blur the input.
  const renaming = useRef(false);
  const unread = item.unread && !active;
  const prs = (item.jobs ?? []).flatMap((j) => j.prs ?? []);
  const prStatuses = usePullRequestStatuses(prs);
  const rowRel = relativeTime(item.updatedAt, now, { compact: true, timeZone });
  const rowExact = formatExactDateTime(item.updatedAt, timeZone);
  const startedBy = item.startedBy
    ? viewer && item.startedBy === viewer
      ? "Started by you"
      : `Started by ${actorDisplayName(item.startedBy)}`
    : undefined;
  const rowSub = [relativeTimeLong(item.updatedAt, now, timeZone), startedBy].filter(Boolean).join(" · ");
  return (
    <>
    <div
      data-testid="chat-row"
      data-chat-id={item.id}
      className={cn(
        "group relative flex h-8 items-center gap-1.5 rounded-md px-2 text-sm transition-colors",
        active ? "bg-muted text-foreground" : "text-foreground/80 hover:bg-muted/60 hover:text-foreground",
      )}
    >
      {editing ? (
        <RenameInput
          initial={item.title}
          onDone={(t) => {
            setEditing(false);
            if (t !== null && t !== item.title) onRename(t);
          }}
        />
      ) : (
        <button
          type="button"
          title={share && item.shared && item.startedBy ? `${item.title} — shared, started by ${item.startedBy}` : item.title}
          onClick={() => onOpen()}
          aria-current={active ? "page" : undefined}
          className={cn(
            "min-w-0 flex-1 truncate text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-1 focus-visible:after:ring-ring",
            unread && "font-semibold text-foreground",
          )}
        >
          {item.title || "Untitled"}
        </button>
      )}
      {item.host && !editing && <Hash className="relative z-10 size-3 shrink-0 text-muted-foreground" aria-label={`In ${hostPlace(item.host)}`} />}
      {share && item.shared && !editing && <Users className="relative z-10 size-3 shrink-0 text-muted-foreground" aria-label="Shared" />}
      {prs.length > 0 && !editing && <PrHover prs={prs} statuses={prStatuses} now={now} timeZone={timeZone} showCount />}
      {!editing && rowRel && rowExact && (
        <Timestamp
          at={item.updatedAt}
          label={rowRel}
          exact={rowExact}
          {...(rowSub ? { sub: rowSub } : {})}
          side="right"
          onClick={() => onOpen()}
          className="relative z-10 cursor-pointer"
          testId="chat-row-time"
        />
      )}
      <span className="relative z-10 flex size-5 shrink-0 items-center justify-center">
        {(item.running || unread) && (
          <span
            role="status"
            aria-label={item.running ? "Working" : "Unread"}
            className={cn(
              "size-1.5 rounded-full group-focus-within:hidden group-hover:hidden group-has-[[data-state=open]]:hidden",
              item.running ? "animate-pulse bg-muted-foreground/60" : "bg-sky-500",
            )}
          />
        )}
        <span className="absolute inset-0 hidden items-center justify-center group-focus-within:flex group-hover:flex has-[[data-state=open]]:flex">
          {/* Not modal: a modal menu traps focus until it is gone, taking it
              back from the rename field as that field focuses itself. */}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="Chat actions" className="rounded p-0.5 text-muted-foreground hover:text-foreground">
                <MoreHorizontal className="size-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              onCloseAutoFocus={(e) => {
                if (renaming.current) {
                  e.preventDefault();
                  renaming.current = false;
                }
              }}
            >
              <DropdownMenuItem
                onSelect={() => {
                  renaming.current = true;
                  setEditing(true);
                }}
              >
                <Pencil />
                Rename
              </DropdownMenuItem>
              {share &&
                (item.shared ? (
                  <>
                    {share.linkable && (
                      <DropdownMenuItem onSelect={() => share.copy(item.id)}>
                        <Link2 />
                        Copy link
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onSelect={() => share.setShared(item.id, false)}>
                      <UserX />
                      Stop sharing
                    </DropdownMenuItem>
                  </>
                ) : (
                  <DropdownMenuItem onSelect={() => share.setShared(item.id, true)}>
                    {share.linkable ? <Link2 /> : <Users />}
                    {share.linkable ? "Share and copy link" : "Share with the team"}
                  </DropdownMenuItem>
                ))}
              <DropdownMenuItem onSelect={action.run}>
                <action.Icon />
                {action.label}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      </span>
    </div>
    {item.jobs && item.jobs.length > 0 && <Jobs jobs={item.jobs} more={item.moreJobs ?? 0} prStatuses={prStatuses} now={now} timeZone={timeZone} onOpen={onOpen} />}
    </>
  );
}

/** A row of an admin's Everyone: its title and whose it is, a tribe's with
 *  a #. No menu: a rename, a share and archive are its people's. */
function EveryoneRow({ item, active, now, timeZone, onOpen }: { item: ConversationListItem; active: boolean; now: number; timeZone?: string; onOpen: () => void }) {
  const owner = ownerLabel(item);
  const rowRel = relativeTime(item.updatedAt, now, { compact: true, timeZone });
  const rowExact = formatExactDateTime(item.updatedAt, timeZone);
  const ownerName = owner ? actorDisplayName(owner) : "";
  const rowSub = [relativeTimeLong(item.updatedAt, now, timeZone), ownerName ? `Started by ${ownerName}` : undefined].filter(Boolean).join(" · ");
  return (
    <div
      data-testid="everyone-row"
      data-chat-id={item.id}
      className={cn(
        "relative flex h-8 items-center gap-1.5 rounded-md px-2 text-sm transition-colors",
        active ? "bg-muted text-foreground" : "text-foreground/80 hover:bg-muted/60 hover:text-foreground",
      )}
    >
      <button
        type="button"
        title={owner ? `${item.title || "Untitled"} — ${owner}` : item.title}
        onClick={onOpen}
        aria-current={active ? "page" : undefined}
        className="min-w-0 flex-1 truncate text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-1 focus-visible:after:ring-ring"
      >
        {item.title || "Untitled"}
      </button>
      {item.host && <Hash className="relative z-10 size-3 shrink-0 text-muted-foreground" aria-label={`In ${hostPlace(item.host)}`} />}
      {owner && <span className="max-w-[35%] shrink-0 truncate text-xs text-muted-foreground" data-testid="chat-owner">{owner}</span>}
      {rowRel && rowExact && (
        <Timestamp
          at={item.updatedAt}
          label={rowRel}
          exact={rowExact}
          {...(rowSub ? { sub: rowSub } : {})}
          side="right"
          onClick={onOpen}
          className="relative z-10 cursor-pointer"
          testId="chat-row-time"
        />
      )}
    </div>
  );
}

/** PR icon (optionally with count) with a hover card listing each PR's
 *  state-colored icon, title, repo#number, freshness, and manual re-check. */
function PrHover({
  prs,
  statuses,
  now,
  timeZone,
  showCount = false,
}: {
  prs: readonly ConversationPr[];
  statuses: ReadonlyMap<string, PrStatusEntry>;
  now: number;
  timeZone?: string;
  showCount?: boolean;
}) {
  const host = useHost();
  const statusData = new Map<string, PrStatus | undefined>();
  for (const [k, v] of statuses) statusData.set(k, v.data);
  const items = prHoverItems(prs, statusData);
  const state = prSummaryState(items.map((p) => p.state));
  const label = `${items.length} pull request${items.length === 1 ? "" : "s"}${state ? ` (${state})` : ""}`;
  const anyFetching = items.some((p) => statuses.get(prKey(p))?.isFetching);
  const checkedAt = prGroupCheckedAt(
    items.map((p) => ({ state: p.state, dataUpdatedAt: statuses.get(prKey(p))?.dataUpdatedAt })),
  );
  const latestErrorEntry = items
    .map((p) => statuses.get(prKey(p)))
    .find((e) => !!e?.error && e.errorUpdatedAt >= e.dataUpdatedAt);
  const checkedExact = checkedAt > 0
    ? formatExactDateTime(new Date(checkedAt).toISOString(), timeZone)
    : undefined;
  const freshnessText = anyFetching
    ? "Checking…"
    : checkedAt > 0 && !latestErrorEntry
      ? prFreshnessLabel(checkedAt, false, now, timeZone) ?? "Not checked yet"
      : latestErrorEntry
        ? "Couldn't check"
        : "Not checked yet";
  const freshnessTitle = !anyFetching && latestErrorEntry
    ? errorText(latestErrorEntry.error).replace(/^[a-z_]+: /, "")
    : checkedExact;

  const handleOpenChange = (open: boolean) => {
    if (!open) return;
    const at = Date.now();
    for (const p of items) {
      const entry = statuses.get(prKey(p));
      if (!entry) continue;
      if (prShouldAutoRefresh(entry, p.state, at, PR_STALE_MS)) {
        void entry.refetch();
      }
    }
  };

  const handleManualRefresh = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    for (const p of items) {
      void statuses.get(prKey(p))?.refetch();
    }
  };

  return (
    <HoverCard openDelay={200} closeDelay={150} onOpenChange={handleOpenChange}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          onClick={(e) => e.stopPropagation()}
          aria-label={label}
          data-testid="pr-hover-trigger"
          data-pr-state={state ?? ""}
          className="relative z-10 flex shrink-0 items-center gap-0.5 rounded px-0.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <GitPullRequest className={cn("size-3 shrink-0", prIconColor(state))} />
          {showCount && items.length}
        </button>
      </HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        sideOffset={8}
        className="w-72 p-1.5"
        data-testid="pr-hover-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col gap-0.5">
          {items.map((p) => {
            const pill = prPill(p.state);
            return (
              <button
                key={`${p.repo.toLowerCase()}#${p.number}`}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  void host.openLink(p.url);
                }}
                title={`Open ${p.repo}#${p.number}`}
                className="group/pr flex w-full items-start gap-2 rounded-sm px-2 py-1.5 text-left transition-colors hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
              >
                <GitPullRequest className={cn("mt-0.5 size-3.5 shrink-0", prIconColor(p.state))} />
                <div className="min-w-0 flex-1">
                  <div className="flex items-start justify-between gap-1.5">
                    <span className="line-clamp-2 text-xs font-medium leading-snug text-foreground">{p.title}</span>
                    <ExternalLink className="mt-0.5 size-3 shrink-0 text-muted-foreground opacity-60 transition-opacity group-hover/pr:opacity-100" aria-hidden />
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span className="truncate">
                      {p.repo}#{p.number}
                    </span>
                    {p.state && <Pill tone={pill.tone}>{pill.label}</Pill>}
                  </div>
                </div>
              </button>
            );
          })}
        </div>
        <div className="mt-1 flex items-center justify-between gap-2 border-t px-2 pt-1.5 text-[11px] text-muted-foreground">
          <span data-testid="pr-hover-freshness" title={freshnessTitle} className="min-w-0 truncate tabular-nums">
            {freshnessText}
          </span>
          <button
            type="button"
            onClick={handleManualRefresh}
            disabled={anyFetching}
            data-testid="pr-hover-refresh"
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={cn("size-3", anyFetching && "animate-spin")} />
            Check again
          </button>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

/** A conversation's jobs under its row: the newest, the rest behind "N more". */
function Jobs({
  jobs,
  more,
  prStatuses,
  now,
  timeZone,
  onOpen,
}: {
  jobs: readonly ConversationJob[];
  more: number;
  prStatuses: ReadonlyMap<string, PrStatusEntry>;
  now: number;
  timeZone?: string;
  onOpen: (job: string) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? jobs : jobs.slice(0, 1);
  const hidden = jobs.length - shown.length + (all ? 0 : more);
  return (
    <div className="mb-0.5 ml-4 border-l pl-2" data-testid="chat-jobs">
      {shown.map((j) => (
        <div
          key={j.job}
          data-testid="chat-job"
          data-job={j.job}
          className="relative flex h-6 w-full items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-muted-foreground hover:bg-muted/60 hover:text-foreground"
        >
          <Bot className="size-3 shrink-0" />
          <button
            type="button"
            onClick={() => onOpen(j.job)}
            title={j.title ?? j.job}
            className="min-w-0 flex-1 truncate text-left outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-1 focus-visible:after:ring-ring"
          >
            {j.title ?? "Job"}
          </button>
          {j.prs && j.prs.length > 0 && <PrHover prs={j.prs} statuses={prStatuses} now={now} timeZone={timeZone} />}
          {j.running && <span role="status" aria-label="Working" className="relative z-10 size-1.5 shrink-0 animate-pulse rounded-full bg-amber-500" />}
        </div>
      ))}
      {hidden > 0 && (
        <button type="button" onClick={() => setAll(true)} className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground" disabled={all}>
          {hidden} more
        </button>
      )}
    </div>
  );
}
