// The thread (Hive's `SidebarChat` + `SidebarChatMessage` +
// `OrchestratorTurnCard`): each turn oldest first — the person's words with
// their files, or a wake (a job it started ended); the working card while
// the turn runs; then the reply, its question, on a wake what the job
// delivered, the jobs it started, the changes it proposes and what it made. The composer under it; Send is Stop
// while a turn runs. A conversation is followed live
// (`conversation/get { wait }`) and marked read while it is open. A host's
// conversation (a Sphinx tribe's) is read-only here: its host alone takes a
// turn in it, so in place of the composer a line says where to reply, and
// Continue here forks it into the viewer's own. In the header, a click on the
// title renames it in place, and Share puts it in the team's list and copies
// its link (./Share) — none on one person's strut (`solo`). A link to one the viewer
// may not read says so, with no composer: there is nothing to reply to. So
// is someone else's that an admin opened from Everyone, or by a link they
// may not read otherwise (plans/jamie-app.md §2.3): read as it is — not made
// theirs, never marked read, no rename or Share, its cards deciding nothing — and
// Continue here forks a copy that is theirs. Under it, every viewer reads
// that admins can read conversations here. A turn its coding agent refused
// because the person is not signed in to it shows how to sign in, and on the
// newest turn Try again (./SignInCard).
import { Fragment, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Eye, Hash, Layers, Loader2, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Square, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { appLink, useHost, useNames, useStrutClient } from "@strut/kit";
import { friendlyError } from "@strut/kit/folds";
import { Markdown } from "./Markdown";
import { cn } from "@/lib/utils";
import { NEW_CHAT, appPlace, hostPlace, inFlight, mayContinue, modelCachePolicy, newestJobCards, ownerLabel, pickedAgent, pickedAgentModel, readRefusal, resolveEffortState, selectedModelName, sendRefusal, signInOf, silentReply, turnContext, turnEffort, turnPick, wakeCarded, wakeOwnedByCard, whereInApp, withoutAsk, type SendRefusal } from "../lib/chat";
import { newlySettled, sameChat, type JamieAsk, type placeOf } from "../lib/embed";
import { NEW_CHAT_PLACEHOLDER, REPLY_PLACEHOLDER, greetingParts } from "../lib/inbox";
import { threadCardKey, threadCards, turnDeliverables, type Shown } from "../lib/artifacts";
import { formatDuration, formatExactDateTime, hasUserMessage, relativeTime, relativeTimeLong, senderLabel, turnMarkers } from "../lib/time";
import { conceptsReadBy, conversationDeliverables, conversationJobIds, conversationLive, conversationRuns, conversationTraceTree, workingLine } from "../lib/trace";
import type { ConversationListItem, ConversationTurn, JobView, WakeMark } from "../lib/types";
import { useAgents, useConversation, useConversationJobs, useEffortPick, useFork, useModelPick, useModels, useNow, useReached, useSend, useStop, useUpdateConversation, useWorkflowBuilderModelPick } from "../hooks";
import { ArtifactCard, type ArtifactGallery, type TurnRuns } from "./ArtifactCard";
import { ConceptGroup } from "./Concepts";
import { ConversationPanel, type PanelView } from "./ConversationPanel";
import { Deliverables } from "./Deliverables";
import { ForYouList, useForYouState } from "./ForYouInbox";
import { ForYouTriagePanel } from "./ForYouTriagePanel";
import { NodePill } from "./NodePill";
import { nodesOnce } from "../lib/about";
import { ThreadCards } from "./PullRequestCard";
import { PrMergePlanSection } from "./PrMergePlanSection";
import { Composer } from "./Composer";
import { JobCard, useJob } from "./JobCard";
import { SecretBox } from "./SecretBox";
import { SignInCard } from "./SignInCard";
import { ErrorCard } from "./ErrorCard";
import { ProposalCard } from "./ProposalCard";
import { CopyButton, IconButton, Notice, PlaceChip, RenameInput, WorkingComet, errorText } from "./bits";
import { ShareMenu } from "./Share";
import { DayDivider, GapHeader, Timestamp } from "./Timestamp";
import { TurnAttachments } from "./Attachments";
import { TestChanges } from "./TestChanges";
import { LingoSavedNotice, PromptWithLingo } from "./UnknownTermHighlight";
import { isPageCard, testChangesPrompt } from "../lib/test-changes";
import { OpenInJamieContext, ReadOnlyContext, useReadOnly, useViewer } from "../viewer";

/** What the app around a thread gives it (`JamieEmbed`'s own props there). */
export interface ThreadEmbed {
  actions: ReactNode;
  place: ReturnType<typeof placeOf>;
  context?: string;
  placeholder?: string;
  onTurnSettled?: (turn: ConversationTurn, session: string) => void;
  /** Messages the app sent itself, and the one thread that takes each. */
  asked: readonly JamieAsk[];
  take: (ask: JamieAsk) => boolean;
  /** Not folded away; and whether its composer takes the focus. */
  open: boolean;
  focus: boolean;
  /** Too narrow for the artifacts beside the thread, however wide the page. */
  narrow: boolean;
}

export interface ThreadProps {
  /** The conversation, or a new one's id before its first turn (`draft`). */
  session: string | null;
  draft: boolean;
  /** Inside another app (./JamieEmbed), on that app's own chats. */
  embed?: ThreadEmbed;
  /** Open conversations from `conversation/list` for the "For you" inbox. */
  conversations?: readonly ConversationListItem[];
  /** Whether the viewer is an admin (for admin-gated proposal approvals). */
  isAdmin?: boolean;
  /** An admin reads it as a reader (`everyone`): opened from Everyone, or a
   *  link they may not read as themselves. */
  everyone?: boolean;
  /** The viewer is an admin: a link they may not read as themselves is read
   *  again as a reader. */
  onReadAsAdmin?: () => void;
  /** One person's strut (`conversation/list`'s `solo`): nobody to share with,
   *  so no Share. */
  solo?: boolean;
  /** The node the draft is about: its first turn carries it, so strut
   *  links the conversation as it starts. */
  about?: string;
  /** The draft's first turn was sent: it is a conversation now. */
  onStarted: (id: string) => void;
  /** Open another conversation (a fork of this one, or a "For you" item). */
  onOpen: (id: string, job?: string) => void;
  /** Fires when the split-pane "For you" triage panel opens or closes so the
   *  chat sidebar can smoothly collapse and restore. */
  onTriageChange?: (open: boolean) => void;
  onShowList?: () => void;
  /** Show this job's newest card (a click on it in the list). */
  focusJob?: { job: string; at: number };
  /** Focus this proposal's approval card in "For you" triage (a `proposal=<id>` deep link). */
  focusProposal?: string | null;
  /** Called when the focused proposal is closed or resolved. */
  onFocusProposalClear?: () => void;
}

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

function spawnExitGhost(el: HTMLElement | null, pane: HTMLElement | null, dirClass: "fade-up" | "fade-down" | "fade-right") {
  if (!el || !pane || prefersReducedMotion()) return;
  const rect = el.getBoundingClientRect();
  const paneRect = pane.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ghost = el.cloneNode(true) as HTMLElement;
  ghost.removeAttribute("id");
  ghost.removeAttribute("data-testid");
  ghost.setAttribute("aria-hidden", "true");
  ghost.querySelectorAll("[id],[data-testid]").forEach((node) => {
    node.removeAttribute("id");
    node.removeAttribute("data-testid");
  });
  ghost.classList.remove("mt-auto", "mb-auto", "hidden");
  ghost.classList.add("jamie-exit-ghost");
  ghost.style.top = `${rect.top - paneRect.top}px`;
  ghost.style.left = `${rect.left - paneRect.left}px`;
  ghost.style.width = `${rect.width}px`;
  pane.appendChild(ghost);
  requestAnimationFrame(() => ghost.classList.add(dirClass));
  setTimeout(() => ghost.remove(), 300);
}

export function Thread({ session, draft, embed, conversations = [], isAdmin = false, everyone = false, onReadAsAdmin, solo = false, about, onStarted, onOpen, onTriageChange, onShowList, focusJob, focusProposal, onFocusProposalClear }: ThreadProps) {
  const host = useHost();
  const client = useStrutClient();
  const qc = useQueryClient();
  const viewer = useViewer();
  const viewerNames = useNames(viewer ? [viewer] : undefined);
  const send = useSend();
  const stop = useStop();
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  /** The run the user explicitly stopped in this thread, so its prompt is
   *  restored into the composer once it settles as cancelled. */
  const stoppedByUser = useRef<string | null>(null);
  const [restore, setRestore] = useState<{ id: string; text: string; force?: boolean } | null>(null);
  const [optimisticFirst, setOptimisticFirst] = useState<{ session: string; prompt: string; title: string } | null>(null);
  // Its first turn, sent from here: until strut has it, it is the viewer's.
  const conv = useConversation(draft ? null : session, everyone, !!embed, optimisticFirst?.session === session);
  const [sendGlide, setSendGlide] = useState(false);
  const [triageMotion, setTriageMotion] = useState(false);
  const triageMotionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevTriageOpen = useRef(false);
  const paneRef = useRef<HTMLDivElement>(null);
  const emptyTopRef = useRef<HTMLDivElement>(null);
  const emptyBottomRef = useRef<HTMLDivElement>(null);
  const triagePanelRef = useRef<HTMLElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const pendingFlip = useRef<{ left: number; top: number; width: number } | null>(null);
  const flipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const update = useUpdateConversation();
  const rename = useUpdateConversation();
  const [renaming, setRenaming] = useState(false);
  /** A title just sent: shown until the conversation is read again. */
  const [renamed, setRenamed] = useState<{ session: string; rev: number; title: string } | null>(null);
  const fork = useFork();
  const [refusal, setRefusal] = useState<SendRefusal | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  /** The thread's content, watched for growth: cards and markdown fill in after the turns. */
  const threadBody = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  pinnedRef.current = pinned;
  /** The artifacts panel beside the thread, and what it shows. */
  const [panel, setPanel] = useState<PanelView | null>(null);
  const [panelExpanded, setPanelExpanded] = useState(false);
  /** Unknown Lingo term keys saved or dismissed during this session. */
  const [resolvedLingoTerms, setResolvedLingoTerms] = useState<Set<string>>(() => new Set());
  const [panelNarrow, setPanelNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < 1024);
  useEffect(() => {
    const onResize = () => setPanelNarrow(window.innerWidth < 1024);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    setRefusal(null);
    setStoppingRunId(null);
    setRestore(null);
    stoppedByUser.current = null;
    stop.reset();
    rename.reset();
    setPanelExpanded(false);
    setResolvedLingoTerms(new Set());
  }, [session]);
  // Its coding agent: chosen by its first message, then its own.
  const begun = !draft && (conv.view?.conversation.turns ?? 0) > 0;
  const startedAgent = begun && conv.view ? (conv.view.conversation.agent ?? "") : null;
  const started = useMemo(() => (startedAgent === null ? null : startedAgent ? { agent: startedAgent } : {}), [startedAgent]);
  // The viewer's current model pick and catalog (shared via cache with Composer).
  const { pick: remembered } = useModelPick();
  const models = useModels();
  const agents = useAgents();

  // Oldest first, as a thread reads.
  const turns = useMemo(() => [...conv.turns].reverse(), [conv.turns]);
  // Each job's view, for its artifacts and whether it still runs.
  const convJobs = useConversationJobs(turns, !draft && turns.length > 0, conv.view?.jobs);
  const jobIds = useMemo(() => conversationJobIds(turns, conv.view?.jobs), [turns, conv.view?.jobs]);
  // The nodes it is linked to, then its jobs'.
  const threadNodes = useMemo(
    () => (draft ? [] : nodesOnce(conv.view?.about, ...jobIds.map((j) => convJobs.jobsById.get(j)?.about))),
    [draft, conv.view?.about, jobIds, convJobs.jobsById],
  );
  const live = conversationLive(turns, convJobs.jobsById);
  const allDeliverables = useMemo(
    () => conversationDeliverables(turns, convJobs.jobsById),
    [turns, convJobs.jobsById],
  );
  // Every run it made, its jobs' included: the panel's trace.
  const traceRuns = useMemo(() => conversationRuns(turns, convJobs.jobsById, conv.view?.jobs), [turns, convJobs.jobsById, conv.view?.jobs]);
  const traceTree = useMemo(() => conversationTraceTree(turns, convJobs.jobsById, conv.view?.jobs), [turns, convJobs.jobsById, conv.view?.jobs]);
  // One card per pull request, and per Requirements card: the newest turn that names it shows it.
  const cards = useMemo(() => threadCards(turns), [turns]);
  // Each job's newest card in the thread (it follows the job's newer turns),
  // and so the jobs whose cards the thread shows: a wake on one of them needs no line.
  const jobCards = useMemo(() => newestJobCards(turns), [turns]);
  const carded = useMemo(() => new Set(jobCards.keys()), [jobCards]);
  const now = useNow();
  const markers = useMemo(
    () => turnMarkers(turns, now, { timeZone: host.timeZone, carded }),
    [turns, now, host.timeZone, carded],
  );
  // A turn launched or settled may have continued a carded job: its card reads the job again.
  useEffect(() => {
    if (conv.view?.rev !== undefined) void qc.invalidateQueries({ queryKey: ["assistant", "job-view"] });
  }, [conv.view?.rev]);
  const newest = conv.view?.turns[0];
  const running = newest && inFlight(newest.status) ? newest : undefined;
  const stopping = !!running && (stop.isPending || running.status === "cancelling" || stoppingRunId === running.runId);
  const unread = conv.view?.conversation.unread;
  // The conversation's effort: a new chat starts on the viewer's remembered
  // effort (`useEffortPick`), then a started chat locks effort only while a
  // guaranteed timed prompt cache is warm on the currently selected model (or
  // while loading / running a turn). Best-effort and no-cache models, expired
  // caches, and mid-chat model switches stay unlocked with the conversation's
  // current effort kept selected by default.
  const cacheModel = conv.view?.conversation.cacheModel;
  const cacheExpiresAt = conv.view?.conversation.cacheExpiresAt;
  const cacheOut = useReached(cacheExpiresAt);
  const activePick = turnPick(remembered, started, models.data, agents.data);
  const selectedModel = selectedModelName(activePick);
  // Default runs on what strut resolves it to, so it follows the conversation's own cache.
  const cacheMode = selectedModel ? modelCachePolicy(selectedModel, models.data)?.mode : conv.view?.conversation.cacheMode;
  const { pick: rememberedEffort, set: setRememberedEffort } = useEffortPick();
  const wbModel = useWorkflowBuilderModelPick();
  const [effortPick, setEffortPick] = useState<{ value: string; clearAfterRev?: number } | null>(null);
  useEffect(() => setEffortPick(null), [session]);
  useEffect(() => {
    if (effortPick?.clearAfterRev !== undefined && conv.view && conv.view.rev !== effortPick.clearAfterRev) {
      setEffortPick(null);
    }
  }, [effortPick?.clearAfterRev, conv.view?.rev]);
  const effortState = resolveEffortState({
    draft,
    loaded: !!conv.view,
    turns: conv.view?.conversation.turns,
    running: !!running,
    cacheModel,
    cacheExpiresAt,
    cacheExpired: cacheOut,
    selectedModel,
    cacheMode,
  });
  const effortFixed = effortState.locked;
  const effort = turnEffort(rememberedEffort, {
    draft,
    fixed: effortFixed,
    loaded: !!conv.view,
    turns: conv.view?.conversation.turns,
    held: conv.view?.conversation.reasoning,
    override: effortPick?.value,
  });
  const onEffortChange = (v: string) => {
    if (!draft) setEffortPick({ value: v });
    setRememberedEffort(v);
  };

  // Clear local stopping state once the run settles, and restore the prompt
  // into the composer when a user-stopped turn finishes cancelling.
  useEffect(() => {
    if (stoppingRunId && running?.runId !== stoppingRunId) setStoppingRunId(null);
    if (newest && newest.status === "cancelled" && !newest.wake && newest.prompt && stoppedByUser.current === newest.runId) {
      stoppedByUser.current = null;
      setRestore({ id: newest.runId, text: newest.prompt });
    }
  }, [newest?.runId, newest?.status, running?.runId, stoppingRunId]);

  const onStop = () => {
    if (!running || stopping) return;
    const { workflow, runId } = running;
    setStoppingRunId(runId);
    stoppedByUser.current = runId;
    stop.mutate(
      { workflow, runId },
      {
        onSuccess: () => conv.refresh(),
        onError: () => {
          setStoppingRunId((cur) => (cur === runId ? null : cur));
          if (stoppedByUser.current === runId) stoppedByUser.current = null;
        },
      },
    );
  };

  // Read while open: the reply that landed is seen.
  useEffect(() => {
    if (session && !draft && unread && !document.hidden) update.mutate({ session, seen: true });
  }, [session, draft, unread, conv.view?.rev]);

  /** The `focusJob` last shown. */
  const shown = useRef<number | null>(null);
  const awaitingFocus = !!focusJob && shown.current !== focusJob.at;
  const awaitingFocusRef = useRef(awaitingFocus);
  awaitingFocusRef.current = awaitingFocus;
  // Another chat opens at its newest message, however far up the last one was read.
  useLayoutEffect(() => {
    pinnedRef.current = true;
    setPinned(true);
    const el = scroller.current;
    if (el && !awaitingFocusRef.current) el.scrollTop = el.scrollHeight;
  }, [session]);
  // Follow the bottom unless the person scrolled up (or a job asked for
  // from the list is yet to be shown).
  useEffect(() => {
    const el = scroller.current;
    if (el && pinned && !awaitingFocus) el.scrollTop = el.scrollHeight;
  }, [turns.length, newest?.status, pinned, embed?.open]);
  // And as the thread grows or the pane resizes after that: job cards,
  // markdown and previews render after the turns are in.
  useEffect(() => {
    const el = scroller.current;
    const body = threadBody.current;
    if (!el || !body || typeof ResizeObserver === "undefined") return;
    const follow = () => {
      if (pinnedRef.current && !awaitingFocusRef.current) el.scrollTop = el.scrollHeight;
    };
    const ro = new ResizeObserver(follow);
    ro.observe(body);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // A job asked for from the list: its newest card, once the turns are in.
  useEffect(() => {
    if (!focusJob || shown.current === focusJob.at || !scroller.current) return;
    const cards = scroller.current.querySelectorAll<HTMLElement>(`[data-testid="job-card"][data-job="${CSS.escape(focusJob.job)}"]`);
    const card = cards[cards.length - 1];
    if (!card) return;
    shown.current = focusJob.at;
    pinnedRef.current = false;
    setPinned(false);
    card.scrollIntoView({ block: "center" });
    card.animate([{ boxShadow: "0 0 0 2px var(--ring)" }, { boxShadow: "0 0 0 0 transparent" }], { duration: 1600 });
  }, [focusJob, turns]);

  /** The turn's context: inside an app, that app, the place in it, what it
   *  says of it, and what it says with this message (`more`). */
  const contextNow = (more?: string) =>
    embed
      ? turnContext(new Date(), host.timeZone, whereInApp(client.app?.name ?? "", embed.place?.line, [embed.context, more].filter(Boolean).join(" ")))
      : turnContext(new Date(), host.timeZone);

  // The app is told of each turn that ends while this page watches: not
  // those that had ended when the chat was first read, unless sent from here.
  const sentHere = useRef(new Set<string>());
  const told = useRef(new Set<string>());
  const readFirst = useRef<string | null>(null);
  useEffect(() => {
    const view = conv.view;
    if (!embed || !session || !view || !sameChat(view.conversation.id, session)) return;
    if (readFirst.current !== session) {
      readFirst.current = session;
      for (const t of newlySettled(view.turns, sentHere.current)) told.current.add(t.runId);
    }
    for (const t of newlySettled(view.turns, told.current).reverse()) {
      told.current.add(t.runId);
      embed.onTurnSettled?.(t, session);
    }
  }, [session, conv.view]);

  // A secret the reply asked for was stored: tell the assistant, in the
  // thread, by name alone (never the value), on the viewer's model.
  const onSecretStored = async (prompt: string, model: string) => {
    if (!session) return;
    await send.mutateAsync({
      session,
      prompt,
      context: contextNow(),
      ...(model ? { model } : {}),
      ...(wbModel.enabled && !started?.agent ? { useWorkflowBuilderModel: true } : {}),
    });
    conv.refresh();
    void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
    setPinned(true);
  };

  const showingOptimistic = !!optimisticFirst && optimisticFirst.session === session && turns.length === 0;
  /** Nothing said in it yet: a draft, or a chat an app named before its first turn. */
  const unsaid = draft || conv.notFound;
  const isEmptyMode = (!session || unsaid) && !showingOptimistic;
  const inbox = useForYouState({ conversations, enabled: !embed && isEmptyMode, focusProposal, onFocusProposalClear });
  const greeting = useMemo(
    () => greetingParts(new Date(now), viewer ? viewerNames.data?.[viewer] : undefined, host.timeZone),
    [now, viewer, viewerNames.data, host.timeZone],
  );

  // Hand off seamlessly once real turns arrive from `conversation/get`.
  useEffect(() => {
    if (turns.length > 0 && optimisticFirst) setOptimisticFirst(null);
  }, [turns.length, optimisticFirst]);

  // Animate split-pane triage & sidebar ONLY when triage actually opens/closes —
  // never on first load or when switching from an existing chat -> New chat.
  useLayoutEffect(() => {
    const openNow = isEmptyMode && inbox.triageOpen;
    if (prevTriageOpen.current === openNow) return;
    prevTriageOpen.current = openNow;
    onTriageChange?.(openNow);
    if (!isEmptyMode) {
      if (triageMotionTimer.current) {
        clearTimeout(triageMotionTimer.current);
        triageMotionTimer.current = null;
      }
      setTriageMotion(false);
      return;
    }
    if (prefersReducedMotion()) return;
    setTriageMotion(true);
    if (triageMotionTimer.current) clearTimeout(triageMotionTimer.current);
    triageMotionTimer.current = setTimeout(() => {
      setTriageMotion(false);
      triageMotionTimer.current = null;
    }, 420);
  }, [isEmptyMode, inbox.triageOpen, onTriageChange]);

  // Keyboard navigation while split-pane triage is open: Esc closes, ↑/↓ step items.
  useEffect(() => {
    if (!isEmptyMode || !inbox.triageOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector("[data-radix-popper-content-wrapper]")) return;
        const tag = (document.activeElement as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") {
          (document.activeElement as HTMLElement).blur();
        }
        e.preventDefault();
        inbox.closeTriage();
        return;
      }
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        inbox.stepSelection(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        inbox.stepSelection(-1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isEmptyMode, inbox.triageOpen, inbox.closeTriage, inbox.stepSelection]);

  // FLIP glide on the single persistent composer ONLY when leaving empty New chat on first send.
  useLayoutEffect(() => {
    if (isEmptyMode) {
      if (flipTimer.current) {
        clearTimeout(flipTimer.current);
        flipTimer.current = null;
      }
      setSendGlide(false);
      const dock = dockRef.current;
      if (dock) {
        dock.style.transition = "";
        dock.style.transform = "";
        dock.style.maxWidth = "";
      }
      return;
    }
    const first = pendingFlip.current;
    const dock = dockRef.current;
    if (!first || !dock) return;
    pendingFlip.current = null;
    if (prefersReducedMotion()) {
      setSendGlide(false);
      return;
    }
    dock.style.transition = "none";
    dock.style.maxWidth = `${first.width + 32}px`;
    const start = dock.getBoundingClientRect();
    const dx = first.left - (start.left + 16);
    const dy = first.top - start.top;
    dock.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    void dock.offsetHeight;
    const frame = requestAnimationFrame(() => {
      dock.style.transition = "transform 460ms cubic-bezier(0.22, 1, 0.36, 1), max-width 460ms cubic-bezier(0.22, 1, 0.36, 1)";
      dock.style.transform = "translate3d(0, 0, 0)";
      dock.style.maxWidth = "800px";
    });
    if (flipTimer.current) clearTimeout(flipTimer.current);
    flipTimer.current = setTimeout(() => {
      dock.style.transition = "";
      dock.style.transform = "";
      dock.style.maxWidth = "";
      setSendGlide(false);
      flipTimer.current = null;
    }, 500);
    return () => cancelAnimationFrame(frame);
  }, [isEmptyMode]);

  useEffect(
    () => () => {
      if (flipTimer.current) clearTimeout(flipTimer.current);
      if (triageMotionTimer.current) clearTimeout(triageMotionTimer.current);
    },
    [],
  );

  const onSend = async (text: string, files: File[], pick: string, asked?: JamieAsk): Promise<boolean> => {
    const agent = pickedAgent(pick);
    const agentModel = pickedAgentModel(pick);
    if (!session) return false;
    setRefusal(null);
    stop.reset();
    const promptText = text || (files.length ? "See the attached files." : "");
    const isFirstFromEmpty = unsaid && isEmptyMode;
    if (isFirstFromEmpty) {
      const rect = dockRef.current?.getBoundingClientRect();
      if (rect && !prefersReducedMotion()) {
        pendingFlip.current = { left: rect.left, top: rect.top, width: rect.width };
        setSendGlide(true);
      }
      spawnExitGhost(emptyTopRef.current, paneRef.current, "fade-up");
      spawnExitGhost(emptyBottomRef.current, paneRef.current, "fade-down");
      if (inbox.triageOpen) {
        spawnExitGhost(triagePanelRef.current, paneRef.current, "fade-right");
        inbox.closeTriage();
      }
      setOptimisticFirst({ session, prompt: promptText, title: promptText.slice(0, 80) || "New conversation" });
    }
    const revBeforeSend = conv.view?.rev;
    const node = asked?.about ?? about;
    try {
      const { runId } = await send.mutateAsync({
        session,
        prompt: promptText,
        context: contextNow(asked?.context),
        ...(agent ? { agent, ...(agentModel ? { agentModel } : {}) } : pick ? { model: pick } : {}),
        ...(agent || effortFixed ? {} : { effort }),
        ...(wbModel.enabled && !agent && !started?.agent ? { useWorkflowBuilderModel: true } : {}),
        ...(wbModel.enabled && !agent && !started?.agent ? { useWorkflowBuilderModel: true } : {}),
        ...(unsaid && node ? { about: node } : {}),
        ...(embed ? { wake: true } : {}),
        files,
      });
      sentHere.current.add(runId);
      setEffortPick((cur) => (cur ? { value: cur.value, clearAfterRev: revBeforeSend ?? -1 } : null));
      if (unsaid) onStarted(session);
      conv.refresh();
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      setPinned(true);
      return true;
    } catch (err) {
      if (isFirstFromEmpty) {
        pendingFlip.current = null;
        setSendGlide(false);
        setOptimisticFirst(null);
      }
      setRefusal(sendRefusal(errorText(err)));
      return false;
    }
  };

  // A message the app sends itself goes once the chat is read and no turn of
  // it runs. One strut refuses is put in the composer: nothing is lost.
  const asked = embed?.asked.find((a) => a.session === session);
  const ready = (unsaid || !!conv.view) && !running && !send.isPending;
  useEffect(() => {
    if (!asked || !ready || !embed?.take(asked)) return;
    void onSend(asked.prompt, [], activePick, asked).then((sent) => {
      if (!sent) setRestore({ id: `asked:${asked.id}`, text: asked.prompt, force: true });
    });
  }, [asked, ready]);

  const named = showingOptimistic
    ? optimisticFirst.title
    : unsaid
      ? ""
      : (conv.view?.conversation.title || (conv.view ? "Untitled" : ""));
  const title = renamed && renamed.session === session && renamed.rev === conv.view?.rev ? renamed.title : named;
  /** A link to a conversation the viewer may not read: nothing to reply to. */
  const unreadable = !unsaid && !!conv.error && !conv.view;
  const refused = unreadable ? readRefusal(errorText(conv.error)) : null;
  // An admin's link to someone else's: read again as a reader, with no
  // "isn't shared with you" on the way.
  const asAdmin = !everyone && !!refused && !!onReadAsAdmin;
  useEffect(() => {
    if (asAdmin) onReadAsAdmin?.();
  }, [asAdmin]);
  const { host: hostName, app: appName } = (!draft && conv.view?.conversation) || {};
  /** Where alone it is continued, when not here: a host, or the app whose chat it is. */
  const hosted = hostName ? hostPlace(hostName) : appName && !embed ? appPlace(appName) : undefined;
  // Someone else's, read from Everyone: the viewer adds nothing to it.
  // Until it is read, it is someone else's: no composer flashes up.
  const reading = everyone && !!session && !hosted && !(conv.view && mayContinue(conv.view, session, viewer));
  // Whose it is (a host's: who started it, beside where it is continued).
  const owner = !conv.view ? "" : hosted ? (conv.view.conversation.startedBy ?? "") : ownerLabel(conv.view.conversation);
  // strut keeps an app's chat as it is: no name of the person's, no sharing.
  const canRename = !!session && !draft && !!conv.view && !reading && !appName;
  const onRename = (t: string | null) => {
    setRenaming(false);
    if (!session || !conv.view || t === null || t === title) return;
    setRenamed({ session, rev: conv.view.rev, title: t });
    rename.mutate({ session, title: t }, { onError: () => setRenamed(null) });
  };
  const continueHere = async () => {
    if (!session) return;
    const row = await fork.mutateAsync({ session, ...(everyone ? { everyone: true } : {}) }).catch(() => null);
    if (row) onOpen(row.id);
  };
  // The chat's page cards still in play, and "Test these changes": asked of
  // Jamie in this chat, or in the viewer's own copy of someone else's,
  // naming this chat either way.
  const pageCards = turns.reduce((n, t) => n + (t.proposals ?? []).filter(isPageCard).length, 0);
  const testChanges = async (usd: number) => {
    if (!session) return;
    const prompt = testChangesPrompt(session, usd);
    const context = turnContext(new Date(), host.timeZone);
    if (!reading) {
      await send.mutateAsync({ session, prompt, context });
      conv.refresh();
      setPinned(true);
      return;
    }
    const row = await fork.mutateAsync({ session, ...(everyone ? { everyone: true } : {}) });
    await send.mutateAsync({ session: row.id, prompt, context });
    onOpen(row.id);
  };
  const chatId = conv.view?.conversation.id;
  const openInJamie = useMemo(() => (embed && chatId ? () => void host.openLink(appLink("strut/jamie", { session: chatId })) : null), [!!embed, chatId, host]);
  return (
    <div
      ref={paneRef}
      className="jamie-shell relative flex h-full min-h-0 flex-col overflow-hidden"
      data-mode={isEmptyMode ? "empty" : "thread"}
      data-send-glide={sendGlide ? "true" : undefined}
    >
      <header className="jamie-header flex h-11 shrink-0 items-center gap-2 border-b px-3">
        {onShowList && (
          <IconButton label="Show chats" onClick={onShowList}>
            <PanelLeftOpen />
          </IconButton>
        )}
        <div className="jamie-header-content flex min-w-0 flex-1 items-center gap-2" aria-hidden={isEmptyMode || undefined}>
          {renaming ? (
            <RenameInput initial={title} onDone={onRename} />
          ) : canRename ? (
            <h1 className="flex min-w-0 flex-1 text-sm font-medium">
              <button
                type="button"
                onClick={() => setRenaming(true)}
                title={title}
                data-testid="chat-title"
                className="group/title -ml-1.5 flex min-w-0 items-center gap-1.5 rounded-md px-1.5 py-1 outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring"
              >
                <span className="truncate">{title}</span>
                <Pencil className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/title:opacity-100 group-focus-visible/title:opacity-100" />
                <span className="sr-only">Rename</span>
              </button>
            </h1>
          ) : (
            <h1 className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>{title}</h1>
          )}
          {threadNodes.length > 0 && (
            <div className="flex shrink-0 items-center gap-1" data-testid="thread-nodes">
              {threadNodes.slice(0, 2).map((n) => (
                <NodePill key={n.node} node={n} />
              ))}
            </div>
          )}
          {session && !draft && conv.view && !reading && !solo && !appName && <ShareMenu session={session} shared={!!conv.view.conversation.shared} onChanged={() => conv.refresh()} />}
          {hosted && <span className="shrink-0 text-xs text-muted-foreground">In {hosted}</span>}
          {everyone && owner && owner !== viewer && <span className="shrink-0 text-xs text-muted-foreground">{owner}'s chat</span>}
          {turns.length > 0 && (
            /* Hive's ArtifactsToggle: what this chat made, beside it. */
            <button
              type="button"
              onClick={() => setPanel((cur) => (cur ? null : "index"))}
              aria-pressed={!!panel}
              aria-label={panel ? "Hide artifacts and trace" : "Show artifacts and trace"}
              title={panel ? "Hide artifacts and trace" : "Show artifacts and trace"}
              data-testid="toggle-conversation-panel"
              className={cn(
                "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors",
                panel ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <Layers className="size-3.5" />
              <span className="tabular-nums">{allDeliverables.items.length + 1}</span>
              {live && <span className="size-1.5 rounded-full bg-sky-500 motion-safe:animate-pulse" title="Live" />}
              {panel ? <PanelRightClose className="size-3.5" /> : <PanelRightOpen className="size-3.5" />}
            </button>
          )}
        </div>
        {embed && <div className="flex shrink-0 items-center gap-1">{embed.actions}</div>}
      </header>
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          className="jamie-workspace"
          data-triage={isEmptyMode && inbox.triageOpen ? "true" : undefined}
          data-triage-motion={isEmptyMode && triageMotion ? "true" : undefined}
        >
          <div className="jamie-ws-left-spacer" aria-hidden="true" />

          <div
            className="jamie-inbox-left"
            data-has-inbox={isEmptyMode && inbox.hasVisible ? "true" : undefined}
            data-inbox-collapsing={isEmptyMode && inbox.sectionCollapsing ? "true" : undefined}
          >
            <div className="jamie-v-spacer-top" aria-hidden="true" />

            <div ref={emptyTopRef} className="jamie-empty-top">
              <div className="jamie-h-pad-left" aria-hidden="true" />
              <h1 className="jamie-greeting" data-testid="new-chat-greeting">
                {greeting.greeting}
                {greeting.name ? (
                  <>
                    {" "}
                    <span className="text-muted-foreground">{greeting.name}</span>
                  </>
                ) : null}
              </h1>
              <div className="jamie-h-pad-right" aria-hidden="true" />
            </div>

            <div
              ref={scroller}
              onScroll={(e) => {
                const el = e.currentTarget;
                const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
                pinnedRef.current = atBottom;
                setPinned(atBottom);
              }}
              className={cn("min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pt-4 pb-12", isEmptyMode && "hidden")}
              data-testid="thread"
            >
              <div ref={threadBody} className="mx-auto flex w-full max-w-3xl flex-col gap-3">
                {unreadable && !asAdmin && <Notice tone={refused ? "warn" : "error"}>{refused ?? errorText(conv.error)}</Notice>}
                {showingOptimistic && (
                  <div className="flex flex-col gap-3" data-testid="optimistic-turn">
                    <div className="jamie-msg-enter flex flex-col items-end gap-1">
                      <div data-chat-bubble="you" className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-primary px-3.5 py-2 text-sm text-primary-foreground shadow-sm">
                        {optimisticFirst.prompt}
                      </div>
                      <span className="px-1 text-[11px] text-muted-foreground">Just now</span>
                    </div>
                    <div className="jamie-working-enter flex items-center gap-2 rounded-lg border bg-card px-3 py-2.5" data-testid="working-card">
                      <WorkingComet className="size-4.5 text-sky-600" />
                      <span className="text-sm font-medium">Jamie is working on it</span>
                    </div>
                  </div>
                )}
                {session && !draft && !conv.view && !conv.error && !showingOptimistic && <p className="text-sm text-muted-foreground">Loading…</p>}
                {conv.hasOlder && (
                  <button
                    type="button"
                    disabled={conv.loadingOlder}
                    onClick={() => void conv.loadOlder()}
                    className="self-center text-xs text-muted-foreground hover:text-foreground disabled:opacity-60"
                  >
                    {conv.loadingOlder ? "Loading earlier turns…" : "Earlier turns"}
                  </button>
                )}
                <ReadOnlyContext.Provider value={reading}>
                  <OpenInJamieContext.Provider value={openInJamie}>
                  <ThreadCards.Provider value={cards}>
                    {turns.map((t, i) => {
                      const marker = markers[i];
                      return (
                        <Fragment key={t.runId}>
                          {marker?.day && <DayDivider at={marker.day.at} label={marker.day.label} exact={marker.day.exact} sub={marker.day.relative} />}
                          {marker?.gap && <GapHeader at={marker.gap.at} label={marker.gap.label} exact={marker.gap.exact} sub={marker.gap.relative} />}
                          <Turn
                            turn={t}
                            conversation={session!}
                            carded={carded}
                            jobCards={jobCards}
                            jobsById={convJobs.jobsById}
                            newest={t.runId === newest?.runId}
                            now={now}
                            timeZone={host.timeZone}
                            stopping={stopping && t.runId === running?.runId}
                            // An app's chat: set here, and told there, with the person's next message.
                            onSecretStored={appName && !embed ? async () => {} : reading || hosted ? undefined : onSecretStored}
                            onEditPrompt={reading || hosted || running ? undefined : (prompt) => setRestore({ id: `${t.runId}:${Date.now()}`, text: prompt, force: true })}
                            onRetry={reading || hosted || running ? undefined : (prompt) => onSend(prompt, [], startedAgent ? (pickedAgent(remembered) === startedAgent ? remembered : "") : (pickedAgent(remembered) ? "" : remembered))}
                            resolvedLingoTerms={resolvedLingoTerms}
                            onLingoResolved={(keys, savedName) => {
                              setResolvedLingoTerms((prev) => {
                                const next = new Set(prev);
                                for (const k of keys) next.add(k);
                                return next;
                              });
                              if (savedName) {
                                void qc.invalidateQueries({ queryKey: ["assistant", "conversation"] });
                              }
                            }}
                          />
                        </Fragment>
                      );
                    })}
                  </ThreadCards.Provider>
                  </OpenInJamieContext.Provider>
                </ReadOnlyContext.Provider>
                {!unreadable && (
                  <PrMergePlanSection
                    deliverables={allDeliverables.items}
                    busy={!!running}
                    {...(reading || hosted
                      ? {}
                      : {
                          onAskJamie: (prompt) =>
                            void onSend(
                              prompt,
                              [],
                              startedAgent
                                ? pickedAgent(remembered) === startedAgent
                                  ? remembered
                                  : ""
                                : pickedAgent(remembered)
                                  ? ""
                                  : remembered,
                            ),
                        })}
                  />
                )}
              </div>
            </div>

            <div className="jamie-composer-dock-wrap">
              <div ref={dockRef} className="jamie-composer-dock">
                <div className="space-y-2">
                {rename.isError && <Notice tone="error">{errorText(rename.error)}</Notice>}
                {stop.isError && <Notice tone="error">{errorText(stop.error)}</Notice>}
                {refusal && <Notice tone={refusal.kind === "error" ? "error" : "warn"}>{refusal.text}</Notice>}
                {!embed && !unreadable && !hosted && !draft && pageCards > 0 && <TestChanges count={pageCards} onTest={testChanges} />}
                {unreadable ? null : hosted ? (
                  <>
                    {fork.isError && <Notice tone="error">{errorText(fork.error)}</Notice>}
                    <div className="flex items-center gap-3 rounded-lg border bg-muted/40 px-3 py-2.5" data-testid="hosted-bar">
                      <Hash className="size-4 shrink-0 text-muted-foreground" />
                      <p className="min-w-0 flex-1 text-sm">In {hosted}: reply there.</p>
                      <Button size="sm" variant="outline" onClick={() => void continueHere()} disabled={fork.isPending}>
                        {fork.isPending && <Loader2 className="animate-spin" />}
                        Continue here
                      </Button>
                    </div>
                  </>
                ) : reading ? (
                  <>
                    {fork.isError && <Notice tone="error">{errorText(fork.error)}</Notice>}
                    <div className="flex items-center gap-3 rounded-lg border bg-muted/40 px-3 py-2.5" data-testid="reader-bar">
                      <Eye className="size-4 shrink-0 text-muted-foreground" />
                      <p className="min-w-0 flex-1 text-sm">{owner ? `${owner}'s conversation` : "Someone else's conversation"}: you are reading it as an admin.</p>
                      <Button size="sm" variant="outline" onClick={() => void continueHere()} disabled={fork.isPending}>
                        {fork.isPending && <Loader2 className="animate-spin" />}
                        Continue here
                      </Button>
                    </div>
                  </>
                ) : (
                  <>
                    {embed?.place && <PlaceChip place={embed.place} />}
                    <Composer
                    placeholder={embed?.placeholder ?? (isEmptyMode ? NEW_CHAT_PLACEHOLDER : REPLY_PLACEHOLDER)}
                    variant={isEmptyMode ? "centered" : "docked"}
                    popoverSide={isEmptyMode ? "bottom" : "top"}
                    draft={draft || !session ? NEW_CHAT : session}
                    focusKey={embed && !embed.focus ? null : session}
                    disabled={!session}
                    sending={send.isPending}
                    onSend={onSend}
                    effort={{
                      value: effort,
                      onChange: effortFixed ? undefined : onEffortChange,
                      ...(effortState.cacheExpiresAt ? { cacheExpiresAt: effortState.cacheExpiresAt } : {}),
                      ...(effortState.lockReason ? { lockReason: effortState.lockReason } : {}),
                      ...(effortState.cacheMode ? { cacheMode: effortState.cacheMode } : {}),
                    }}
                    workflowBuilderModel={wbModel.available ? { enabled: wbModel.enabled, model: wbModel.model!, onChange: wbModel.set } : undefined}
                    started={started}
                    running={running ? { stopping, onStop } : null}
                    restore={restore}
                  />
                  </>
                )}
              </div>
              </div>
            </div>

            <div ref={emptyBottomRef} className="jamie-empty-bottom">
              {isEmptyMode && (
                <ForYouList
                  rows={inbox.allRows}
                  pendingCount={inbox.pendingCount}
                  selectedId={inbox.selectedId}
                  triageOpen={inbox.triageOpen}
                  expandedAll={inbox.expandedAll}
                  sectionCollapsing={inbox.sectionCollapsing}
                  onToggleExpand={() => inbox.setExpandedAll((v) => !v)}
                  onSelect={inbox.selectItem}
                />
              )}
            </div>

            <div className="jamie-v-spacer-bottom" aria-hidden="true" />
          </div>

          <aside ref={triagePanelRef} className="jamie-triage-panel" aria-label="Item details" aria-hidden={!inbox.triageOpen || undefined}>
            {isEmptyMode && inbox.renderedItem && (
              <ForYouTriagePanel
                item={inbox.renderedItem}
                conversations={conversations}
                isAdmin={isAdmin}
                position={inbox.selectedPosition}
                pendingCount={inbox.pendingCount}
                switching={inbox.switching}
                onPrev={() => inbox.stepSelection(-1)}
                onNext={() => inbox.stepSelection(1)}
                onClose={inbox.closeTriage}
                onOpenChat={(id, job) => {
                  inbox.closeTriage();
                  onOpen(id, job);
                }}
                onResolved={inbox.resolveAndAdvance}
              />
            )}
          </aside>

          <div
            className={cn(
              "pointer-events-none absolute bottom-4 left-1/2 z-40 inline-flex h-8 max-w-[min(520px,calc(100%-32px))] -translate-x-1/2 items-center rounded-full border border-border bg-popover px-3.5 text-xs text-popover-foreground shadow-lg transition-all duration-200",
              isEmptyMode && inbox.toast ? "translate-y-0 opacity-100" : "translate-y-2.5 opacity-0",
            )}
            role="status"
            aria-live="polite"
            data-testid="for-you-toast"
          >
            <span className="truncate">{inbox.toast ?? ""}</span>
          </div>
        </div>
        {panel && session && turns.length > 0 && (
          <ConversationPanel
            view={panel}
            onViewChange={setPanel}
            onClose={() => {
              setPanel(null);
              setPanelExpanded(false);
            }}
            narrow={panelNarrow || !!embed?.narrow}
            conversation={session}
            live={live}
            deliverables={allDeliverables.items}
            runs={allDeliverables.runs}
            trace={traceRuns}
            traceTree={traceTree}
            hasOlder={conv.hasOlder}
            loadingOlder={conv.loadingOlder}
            loadOlder={conv.loadOlder}
            expanded={panelExpanded}
            onExpandedChange={setPanelExpanded}
          />
        )}
      </div>
    </div>
  );
}

/** The runs a turn knows, for its files: its own, the job runs a wake woke
 *  on, the jobs it started or continued. A job run whose workflow the turn
 *  does not know is left out: its card finds the run (`job/get`). */
function turnRuns(turn: ConversationTurn): TurnRuns {
  const byJob = new Map<string, { workflow: string; runId: string }>();
  const byRun = new Map<string, { workflow: string; runId: string }>([[turn.runId, { workflow: turn.workflow, runId: turn.runId }]]);
  for (const j of [...(turn.delivered ?? []), ...turn.jobs]) {
    if (!j.workflow) continue;
    const r = { workflow: j.workflow, runId: j.runId };
    byJob.set(j.job, r);
    byRun.set(j.runId, r);
  }
  return { byJob, byRun };
}

function Turn({
  turn,
  conversation,
  carded,
  jobCards,
  jobsById,
  newest,
  now,
  timeZone,
  stopping,
  onSecretStored,
  onEditPrompt,
  onRetry,
  resolvedLingoTerms,
  onLingoResolved,
}: {
  turn: ConversationTurn;
  conversation: string;
  carded: ReadonlySet<string>;
  /** Each job's newest card's run (`newestJobCards`). */
  jobCards: ReadonlyMap<string, string>;
  /** The conversation's jobs, for the working card's line. */
  jobsById?: ReadonlyMap<string, JobView>;
  newest: boolean;
  /** Current clock epoch ms for relative timestamps. */
  now: number;
  timeZone?: string;
  stopping?: boolean;
  onSecretStored?: (prompt: string, model: string) => Promise<void>;
  onEditPrompt?: (prompt: string) => void;
  /** Send this turn's message again, on the conversation's agent. */
  onRetry?: (prompt: string) => Promise<unknown>;
  resolvedLingoTerms: ReadonlySet<string>;
  onLingoResolved: (keys: string[], savedName?: string) => void;
}) {
  const viewer = useViewer();
  const readOnly = useReadOnly();
  const [savedLingo, setSavedLingo] = useState<string | null>(null);
  useEffect(() => {
    if (!savedLingo) return;
    const t = setTimeout(() => setSavedLingo(null), 3500);
    return () => clearTimeout(t);
  }, [savedLingo]);
  const working = inFlight(turn.status);
  // Its coding agent is not signed in: how to sign in, and on the newest
  // turn the message again — its words back in the composer when it had files.
  const signIn = turn.status === "error" ? signInOf(turn.error) : null;
  const friendly = turn.status === "error" && !signIn ? friendlyError(turn.error) : null;
  const prompt = newest && !turn.wake ? turn.prompt : undefined;
  const files = !!turn.attachments?.length;
  const ownedByCard = wakeOwnedByCard(turn, carded);
  // A secret the reply asks for (its name checked by strut's `replyOf`): a
  // masked box on the newest turn only, where the viewer can reply here —
  // not someone else's read as an admin, nor a host's (a tribe's), which is
  // continued there and refuses the turn naming it.
  const secret = onSecretStored && newest && turn.status === "success" && !ownedByCard ? turn.secret : undefined;
  const runs = useMemo(() => turnRuns(turn), [turn]);
  const orchestratorReads = useMemo(() => conceptsReadBy(turn.concepts), [turn.concepts]);
  const silent = silentReply(turn.text);
  const showReply = !working && !!turn.text && !silent && !ownedByCard;
  const showAsk = !working && !!turn.ask && !ownedByCard;
  const cards = useContext(ThreadCards);
  // The job a pull request in the reply came from: the one a wake woke on,
  // or the only one the turn started.
  const prJob = turn.wake && turn.wake !== true ? turn.wake.job : turn.jobs.length === 1 ? turn.jobs[0]!.job : undefined;
  const { delivered, own } = useMemo(() => turnDeliverables(turn), [turn]);
  // A pull request, or a Requirements card, shows once in the thread: in the newest turn naming it.
  const shownHere = ({ artifact }: Shown) => {
    const key = threadCardKey(artifact);
    return !key || cards.get(key)?.runId === turn.runId;
  };
  const card = ({ artifact, job }: Shown, open?: boolean, gallery?: ArtifactGallery) => {
    const from = job ?? prJob;
    return <ArtifactCard artifact={artifact} runs={runs} conversation={conversation} defaultOpen={!!open} {...(gallery ? { gallery } : {})} {...(from ? { job: from } : {})} />;
  };
  const userRel = relativeTime(turn.at, now, { timeZone });
  const userExact = formatExactDateTime(turn.at, timeZone);
  const userSub = [relativeTimeLong(turn.at, now, timeZone), senderLabel(turn.by, viewer, { readOnly })].filter(Boolean).join(" · ");
  const replyAt = turn.details?.finishedAt ?? turn.at;
  const replyRel = relativeTime(replyAt, now, { timeZone });
  const replyExact = formatExactDateTime(replyAt, timeZone);
  const replyDur = formatDuration(turn.details?.durationMs);
  const replySub = [relativeTimeLong(replyAt, now, timeZone), "Jamie", replyDur ? `Replied in ${replyDur}` : undefined].filter(Boolean).join(" · ");
  return (
    <div className="flex flex-col gap-2 empty:hidden" data-testid="turn" data-run-id={turn.runId} data-status={turn.status}>
      {turn.wake ? (
        !wakeCarded(turn.wake, carded) && <WakeLine wake={turn.wake} at={turn.at} now={now} timeZone={timeZone} />
      ) : hasUserMessage(turn) ? (
        <div className="flex flex-col items-end gap-1">
          {turn.prompt && (
            <div data-chat-bubble="you" className="group/you relative max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-primary py-2 pl-3 pr-8 text-sm text-primary-foreground shadow-sm">
              <PromptWithLingo
                prompt={turn.prompt}
                unknownTerms={turn.unknownTerms}
                readOnly={readOnly}
                conversationId={conversation}
                runId={turn.runId}
                resolvedTerms={resolvedLingoTerms}
                onResolved={(keys, savedName) => {
                  onLingoResolved(keys, savedName);
                  if (savedName) setSavedLingo(savedName);
                }}
              />
              <CopyButton
                text={turn.prompt}
                label="Copy message"
                className="absolute right-1 top-1 text-primary-foreground/70 opacity-0 transition-opacity hover:bg-primary-foreground/15 hover:text-primary-foreground focus-visible:opacity-100 group-hover/you:opacity-100"
              />
            </div>
          )}
          {savedLingo && <LingoSavedNotice name={savedLingo} />}
          {turn.attachments?.length ? <TurnAttachments files={turn.attachments} workflow={turn.workflow} runId={turn.runId} /> : null}
          {userRel && userExact && (
            <div className="flex items-center px-1">
              <Timestamp at={turn.at} label={userRel} exact={userExact} {...(userSub ? { sub: userSub } : {})} testId="message-time" />
            </div>
          )}
        </div>
      ) : null}
      {working && (
        <div className="flex items-center gap-2 rounded-lg border bg-card px-3 py-2.5" data-testid="working-card">
          <WorkingComet className="size-4.5 text-sky-600" />
          <span className="min-w-0 truncate text-sm font-medium">{stopping || turn.status === "cancelling" ? "Stopping…" : (workingLine(turn, jobsById) ?? "Jamie is working on it")}</span>
        </div>
      )}
      {/* What the turn read itself, before any job it starts reads its own. */}
      <ConceptGroup who="Orchestrator" concepts={orchestratorReads} defaultOpen className="px-1" />
      {showReply && (
        <div className="flex flex-col gap-1">
          <div data-chat-bubble="assistant" className="group/reply relative rounded-2xl bg-muted/40 py-2 pl-3 pr-8 shadow-sm">
            {/* The question shows once, in the ask box below. */}
            <Markdown text={withoutAsk(turn.text!, turn.ask)} />
            <CopyButton text={turn.text!} label="Copy reply" className="absolute right-1 top-1 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/reply:opacity-100" />
          </div>
          {replyRel && replyExact && (
            <div className="flex items-center px-1">
              <Timestamp at={replyAt} label={replyRel} exact={replyExact} {...(replySub ? { sub: replySub } : {})} testId="reply-time" />
            </div>
          )}
        </div>
      )}
      {showAsk && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2" data-testid="turn-ask">
          <Markdown text={turn.ask!} />
        </div>
      )}
      {secret && onSecretStored && <SecretBox name={secret} tell={onSecretStored} />}
      {!working && <Deliverables items={delivered.filter(shownHere)} runs={runs} card={card} />}
      {signIn ? (
        <SignInCard
          agent={signIn.agent}
          {...(signIn.command ? { command: signIn.command } : {})}
          {...(prompt && onRetry && !files ? { onRetry: () => onRetry(prompt) } : {})}
          {...(prompt && onEditPrompt && files ? { onEdit: () => onEditPrompt(prompt) } : {})}
        />
      ) : friendly ? (
        <ErrorCard
          error={friendly}
          {...(friendly.retryable && prompt && onRetry && !files ? { onRetry: () => onRetry(prompt) } : {})}
          {...(friendly.retryable && prompt && onEditPrompt && files ? { onEdit: () => onEditPrompt(prompt) } : {})}
        />
      ) : (
        turn.status === "error" && <Notice tone="error">{turn.error ?? "This turn failed."}</Notice>
      )}
      {turn.status === "cancelled" && (
        <div className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <Square className="size-2.5 fill-current" />
            Stopped
          </span>
          {!turn.wake && turn.prompt && onEditPrompt && (
            <button
              type="button"
              onClick={() => onEditPrompt(turn.prompt!)}
              className="text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              Edit
            </button>
          )}
        </div>
      )}
      {turn.status === "stale" && <Notice>This turn was cut off when the server restarted.</Notice>}
      {turn.jobs.map((j) => (
        <JobCard
          key={`${j.job}:${j.runId}`}
          job={j.job}
          runId={j.runId}
          {...(j.workflow ? { workflow: j.workflow } : {})}
          conversation={conversation}
          follows={jobCards.get(j.job) === j.runId}
          at={turn.at}
          now={now}
        />
      ))}
      {/* A card a newer one replaced while it waited is gone: the newer one says it all. */}
      {turn.proposals
        .filter((p) => !p.replacedBy)
        .map((p) => (
          <ProposalCard key={p.id} brief={p} />
        ))}
      <Deliverables items={own.filter(shownHere)} runs={runs} card={card} />
    </div>
  );
}

/** A wake on a job the thread has no card for (a host's, another strut's):
 *  it ended, and the assistant says what came of it. */
function WakeLine({ wake, at, now, timeZone }: { wake: WakeMark | true; at: string; now: number; timeZone?: string }) {
  const jobs = wake === true ? [] : [wake, ...(wake.also ?? [])].filter((w) => w.proposal === undefined);
  const first = jobs[0];
  const job = useJob(first?.job ?? "", false);
  const more = Math.max(jobs.length - 1, 0);
  const name = first ? (job.data?.title ?? first.job) : "A job";
  const rel = relativeTime(at, now, { timeZone });
  const exact = formatExactDateTime(at, timeZone);
  const sub = [relativeTimeLong(at, now, timeZone), "Background job update"].filter(Boolean).join(" · ");
  return (
    <div className={cn("flex items-center gap-1.5 px-1 text-xs text-muted-foreground")} data-testid="wake-line">
      <Zap className="size-3 shrink-0 text-amber-500" />
      <span className="min-w-0 truncate">
        {name}
        {more ? ` and ${more} more` : ""}
        {first?.peer ? ` on @${first.peer}` : ""} finished
      </span>
      {rel && exact && <Timestamp at={at} label={rel} exact={exact} {...(sub ? { sub } : {})} className="ml-auto" testId="wake-time" />}
    </div>
  );
}
