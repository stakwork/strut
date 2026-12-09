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
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Eye, Hash, Info, Layers, Loader2, MessageCircle, PanelLeftOpen, PanelRightClose, PanelRightOpen, Pencil, Square, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useAppState, useHost } from "@strut/kit";
import { Markdown } from "./Markdown";
import { cn } from "@/lib/utils";
import { DEFAULT_EFFORT, NEW_CHAT, cacheCountdown, detailParts, effortLocked, hostPlace, inFlight, mayContinue, ownerLabel, pickedAgent, pickedAgentModel, readRefusal, sendRefusal, signInOf, silentReply, toolCalls, turnContext, withoutAsk, type SendRefusal } from "../lib/chat";
import { turnDeliverables, type Shown } from "../lib/artifacts";
import { conversationDeliverables, foldConversationConcepts, type ConceptPill } from "../lib/trace";
import type { ConversationTurn, TurnDetails, WakeMark } from "../lib/types";
import { useClock, useConversation, useConversationEvents, useConversationJobs, useFork, useModelPick, useReached, useSend, useStop, useUpdateConversation } from "../hooks";
import { ArtifactCard, type TurnRuns } from "./ArtifactCard";
import type { SelectedConcept } from "./ConceptReader";
import { ConceptStrip } from "./ConceptStrip";
import { ConversationPanel, type PanelView } from "./ConversationPanel";
import { Deliverables } from "./Deliverables";
import { ThreadPrs } from "./PullRequestCard";
import { prKey, prOf } from "../lib/pr";
import { Composer } from "./Composer";
import { JobCard, useJob } from "./JobCard";
import { SecretBox } from "./SecretBox";
import { SignInCard } from "./SignInCard";
import { ProposalCard } from "./ProposalCard";
import { CopyButton, IconButton, Notice, RenameInput, errorText } from "./bits";
import { ShareMenu } from "./Share";
import { TurnAttachments } from "./Attachments";
import { ReadOnlyContext, useViewer } from "../viewer";

export interface ThreadProps {
  /** The conversation, or a new one's id before its first turn (`draft`). */
  session: string | null;
  draft: boolean;
  /** An admin reads it as a reader (`everyone`): opened from Everyone, or a
   *  link they may not read as themselves. */
  everyone?: boolean;
  /** The viewer is an admin: a link they may not read as themselves is read
   *  again as a reader. */
  onReadAsAdmin?: () => void;
  /** One person's strut (`conversation/list`'s `solo`): nobody to share with,
   *  so no Share. */
  solo?: boolean;
  /** The draft's first turn was sent: it is a conversation now. */
  onStarted: (id: string) => void;
  /** Open another conversation (a fork of this one). */
  onOpen: (id: string) => void;
  onShowList?: () => void;
  /** Show this job's newest card (a click on it in the list). */
  focusJob?: { job: string; at: number };
}

export function Thread({ session, draft, everyone = false, onReadAsAdmin, solo = false, onStarted, onOpen, onShowList, focusJob }: ThreadProps) {
  const host = useHost();
  const qc = useQueryClient();
  const viewer = useViewer();
  const conv = useConversation(draft ? null : session, everyone);
  const send = useSend();
  const stop = useStop();
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null);
  /** The run the user explicitly stopped in this thread, so its prompt is
   *  restored into the composer once it settles as cancelled. */
  const stoppedByUser = useRef<string | null>(null);
  const [restore, setRestore] = useState<{ id: string; text: string; force?: boolean } | null>(null);
  const update = useUpdateConversation();
  const rename = useUpdateConversation();
  const [renaming, setRenaming] = useState(false);
  /** A title just sent: shown until the conversation is read again. */
  const [renamed, setRenamed] = useState<{ session: string; rev: number; title: string } | null>(null);
  const fork = useFork();
  const [refusal, setRefusal] = useState<SendRefusal | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  // Each turn's details (time, model, spend, tool calls): the viewer's, in every thread.
  const [details, setDetails] = useAppState<boolean>("turnDetails", false);
  /** The artifacts panel beside the thread, and what it shows. */
  const [panel, setPanel] = useState<PanelView | null>(null);
  const [selectedConcept, setSelectedConcept] = useState<SelectedConcept | null>(null);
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
    setSelectedConcept(null);
    stoppedByUser.current = null;
    stop.reset();
    rename.reset();
  }, [session]);
  // Its coding agent: chosen by its first message, then its own.
  const begun = effortLocked(draft, conv.view?.conversation.turns);
  const startedAgent = begun && conv.view ? (conv.view.conversation.agent ?? "") : null;
  const started = useMemo(() => (startedAgent === null ? null : startedAgent ? { agent: startedAgent } : {}), [startedAgent]);
  // Try again after a sign-in runs on the model the viewer picked for that agent.
  const { pick: remembered } = useModelPick();

  // Oldest first, as a thread reads.
  const turns = useMemo(() => [...conv.turns].reverse(), [conv.turns]);
  // Shared run/events & job-view feeds powering the Concept lines, "Concepts read" and Artifacts.
  const convEvents = useConversationEvents(turns, !draft && turns.length > 0);
  const convJobs = useConversationJobs(turns, conv.view?.conversation.jobs, !draft && turns.length > 0);
  const concepts = useMemo(
    () => foldConversationConcepts(turns, convEvents.eventsByRun, convJobs.jobTitles),
    [turns, convEvents.eventsByRun, convJobs.jobTitles],
  );
  const allDeliverables = useMemo(
    () => conversationDeliverables(turns, convJobs.jobsById),
    [turns, convJobs.jobsById],
  );
  const openConcept = (next: SelectedConcept) => {
    setSelectedConcept(next);
    setPanel("concept");
  };
  const onSelectConcept = (ref_id: string, name: string, peer?: string) => openConcept({ ref_id, name, ...(peer ? { peer } : {}) });
  // One card per pull request: the newest turn that names it shows it.
  const threadPrs = useMemo(() => {
    const owner = new Map<string, string>();
    for (const t of turns) {
      const { delivered, own } = turnDeliverables(t);
      for (const { artifact } of [...delivered, ...own]) {
        const pr = prOf(artifact);
        if (pr) owner.set(prKey(pr), t.runId);
      }
    }
    return owner;
  }, [turns]);
  // The jobs whose cards the thread shows: a wake on one of them needs no line.
  const carded = useMemo(() => new Set(turns.flatMap((t) => t.jobs.map((j) => j.job))), [turns]);
  const newest = conv.view?.turns[0];
  const running = newest && inFlight(newest.status) ? newest : undefined;
  const stopping = !!running && (stop.isPending || running.status === "cancelling" || stoppingRunId === running.runId);
  const unread = conv.view?.conversation.unread;
  // The conversation's effort: picked before its first message, then its own
  // while its prompt cache is warm, and open to a new pick once that ran out
  // (never while a turn of it runs). Until the view loads, the pick stands
  // (a chat just sent from a draft); unpicked, it is the conversation's.
  const cacheExpiresAt = conv.view?.conversation.cacheExpiresAt;
  const cacheOut = useReached(cacheExpiresAt);
  const [effortPick, setEffortPick] = useState<string | null>(null);
  useEffect(() => setEffortPick(null), [session]);
  const effortFixed = effortLocked(draft, conv.view?.conversation.turns, cacheOut && !running);
  const held = conv.view?.conversation.reasoning ?? DEFAULT_EFFORT;
  const effort = effortFixed && conv.view ? held : (effortPick ?? (conv.view ? held : DEFAULT_EFFORT));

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
  // Follow the bottom unless the person scrolled up (or a job asked for
  // from the list is yet to be shown).
  useEffect(() => {
    const el = scroller.current;
    if (el && pinned && !(focusJob && shown.current !== focusJob.at)) el.scrollTop = el.scrollHeight;
  }, [turns.length, newest?.status, pinned]);

  // A job asked for from the list: its newest card, once the turns are in.
  useEffect(() => {
    if (!focusJob || shown.current === focusJob.at || !scroller.current) return;
    const cards = scroller.current.querySelectorAll<HTMLElement>(`[data-testid="job-card"][data-job="${CSS.escape(focusJob.job)}"]`);
    const card = cards[cards.length - 1];
    if (!card) return;
    shown.current = focusJob.at;
    setPinned(false);
    card.scrollIntoView({ block: "center" });
    card.animate([{ boxShadow: "0 0 0 2px var(--ring)" }, { boxShadow: "0 0 0 0 transparent" }], { duration: 1600 });
  }, [focusJob, turns]);

  // A secret the reply asked for was stored: tell the assistant, in the
  // thread, by name alone (never the value), on the viewer's model.
  const onSecretStored = async (prompt: string, model: string) => {
    if (!session) return;
    await send.mutateAsync({ session, prompt, context: turnContext(new Date(), host.timeZone), ...(model ? { model } : {}) });
    conv.refresh();
    void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
    setPinned(true);
  };

  const onSend = async (text: string, files: File[], pick: string): Promise<boolean> => {
    const agent = pickedAgent(pick);
    const agentModel = pickedAgentModel(pick);
    if (!session) return false;
    setRefusal(null);
    stop.reset();
    try {
      await send.mutateAsync({
        session,
        prompt: text || (files.length ? "See the attached files." : ""),
        context: turnContext(new Date(), host.timeZone),
        ...(agent ? { agent, ...(agentModel ? { agentModel } : {}) } : pick ? { model: pick } : {}),
        ...(effortFixed ? {} : { effort }),
        files,
      });
      if (draft) onStarted(session);
      conv.refresh();
      void qc.invalidateQueries({ queryKey: ["assistant", "list"] });
      setPinned(true);
      return true;
    } catch (err) {
      setRefusal(sendRefusal(errorText(err)));
      return false;
    }
  };

  const named = draft ? "New chat" : (conv.view?.conversation.title || (conv.view ? "Untitled" : ""));
  const title = renamed && renamed.session === session && renamed.rev === conv.view?.rev ? renamed.title : named;
  /** A link to a conversation the viewer may not read: nothing to reply to. */
  const unreadable = !draft && !!conv.error && !conv.view;
  const refused = unreadable ? readRefusal(errorText(conv.error)) : null;
  // An admin's link to someone else's: read again as a reader, with no
  // "isn't shared with you" on the way.
  const asAdmin = !everyone && !!refused && !!onReadAsAdmin;
  useEffect(() => {
    if (asAdmin) onReadAsAdmin?.();
  }, [asAdmin]);
  const hosted = draft ? undefined : conv.view?.conversation.host;
  // Someone else's, read from Everyone: the viewer adds nothing to it.
  // Until it is read, it is someone else's: no composer flashes up.
  const reading = everyone && !!session && !hosted && !(conv.view && mayContinue(conv.view, session, viewer));
  // Whose it is (a host's: who started it, beside where it is continued).
  const owner = !conv.view ? "" : hosted ? (conv.view.conversation.startedBy ?? "") : ownerLabel(conv.view.conversation);
  const canRename = !!session && !draft && !!conv.view && !reading;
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
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        {onShowList && (
          <IconButton label="Show chats" onClick={onShowList}>
            <PanelLeftOpen />
          </IconButton>
        )}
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
        {session && !draft && conv.view && !reading && !solo && <ShareMenu session={session} shared={!!conv.view.conversation.shared} onChanged={() => conv.refresh()} />}
        {hosted && <span className="shrink-0 text-xs text-muted-foreground">In {hostPlace(hosted)}</span>}
        {everyone && owner && owner !== viewer && <span className="shrink-0 text-xs text-muted-foreground">{owner}'s chat</span>}
        {turns.length > 0 && (
          <>
            <IconButton label={details ? "Hide details" : "Show details"} pressed={details} onClick={() => setDetails(!details)} className="size-6 [&_svg]:size-3.5">
              <Info />
            </IconButton>
            {/* Hive's ArtifactsToggle: what this chat made, and the Concepts it read, beside it. */}
            <button
              type="button"
              onClick={() => setPanel((cur) => (cur ? null : "index"))}
              aria-pressed={!!panel}
              aria-label={panel ? "Hide artifacts" : "Show artifacts"}
              title={panel ? "Hide artifacts" : "Show artifacts"}
              data-testid="toggle-conversation-panel"
              className={cn(
                "inline-flex h-6 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs transition-colors",
                panel ? "bg-muted text-foreground" : "text-muted-foreground hover:bg-muted hover:text-foreground",
              )}
            >
              <Layers className="size-3.5" />
              <span className="tabular-nums">{allDeliverables.items.length + 1}</span>
              {convEvents.anyLive && <span className="size-1.5 rounded-full bg-sky-500 motion-safe:animate-pulse" title="Live" />}
              {panel ? <PanelRightClose className="size-3.5" /> : <PanelRightOpen className="size-3.5" />}
            </button>
          </>
        )}
      </header>
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div className="flex min-w-0 flex-1 flex-col">
      <div
        ref={scroller}
        onScroll={(e) => {
          const el = e.currentTarget;
          setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
        }}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4"
        data-testid="thread"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-3">
          {!session && <Empty />}
          {session && draft && <Empty />}
          {unreadable && !asAdmin && <Notice tone={refused ? "warn" : "error"}>{refused ?? errorText(conv.error)}</Notice>}
          {session && !draft && !conv.view && !conv.error && <p className="text-sm text-muted-foreground">Loading…</p>}
          {conv.hasOlder && (
            <button type="button" onClick={() => void conv.loadOlder()} className="self-center text-xs text-muted-foreground hover:text-foreground">
              Earlier turns
            </button>
          )}
          <ReadOnlyContext.Provider value={reading}>
            <ThreadPrs.Provider value={threadPrs}>
              {turns.map((t) => (
                <Turn
                  key={t.runId}
                  turn={t}
                  conversation={session!}
                  carded={carded}
                  newest={t.runId === newest?.runId}
                  details={details}
                  cacheExpiresAt={t.runId === newest?.runId ? cacheExpiresAt : undefined}
                  stopping={stopping && t.runId === running?.runId}
                  concepts={concepts.byTurn.get(t.runId)}
                  conceptsByJob={concepts.byJob}
                  onSelectConcept={onSelectConcept}
                  onOpenConcepts={() => setPanel("concepts")}
                  onSecretStored={reading || hosted ? undefined : onSecretStored}
                  onEditPrompt={reading || hosted || running ? undefined : (prompt) => setRestore({ id: `${t.runId}:${Date.now()}`, text: prompt, force: true })}
                  onRetry={reading || hosted || running ? undefined : (prompt) => onSend(prompt, [], startedAgent && pickedAgent(remembered) === startedAgent ? remembered : "")}
                />
              ))}
            </ThreadPrs.Provider>
          </ReadOnlyContext.Provider>
        </div>
      </div>
      <div className="shrink-0 px-3 pb-3 md:px-4 md:pb-4">
        <div className="mx-auto w-full max-w-3xl space-y-2">
          {rename.isError && <Notice tone="error">{errorText(rename.error)}</Notice>}
          {stop.isError && <Notice tone="error">{errorText(stop.error)}</Notice>}
          {refusal && <Notice tone={refusal.kind === "error" ? "error" : "warn"}>{refusal.text}</Notice>}
          {unreadable ? null : hosted ? (
            <>
              {fork.isError && <Notice tone="error">{errorText(fork.error)}</Notice>}
              <div className="flex items-center gap-3 rounded-lg border bg-muted/40 px-3 py-2.5" data-testid="hosted-bar">
                <Hash className="size-4 shrink-0 text-muted-foreground" />
                <p className="min-w-0 flex-1 text-sm">In {hostPlace(hosted)}: reply there.</p>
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
            <Composer
              placeholder="Message Jamie"
              draft={draft || !session ? NEW_CHAT : session}
              focusKey={session}
              disabled={!session}
              sending={send.isPending}
              onSend={onSend}
              effort={{ value: effort, onChange: effortFixed ? undefined : setEffortPick }}
              started={started}
              running={running ? { stopping, onStop } : null}
              restore={restore}
            />
          )}
        </div>
      </div>
        </div>
        {panel && session && turns.length > 0 && (
          <ConversationPanel
            view={panel}
            onViewChange={setPanel}
            onClose={() => setPanel(null)}
            narrow={panelNarrow}
            conversation={session}
            live={convEvents.anyLive}
            concepts={concepts.all}
            deliverables={allDeliverables.items}
            runs={allDeliverables.runs}
            selectedConcept={selectedConcept}
            onSelectConcept={openConcept}
          />
        )}
      </div>
    </div>
  );
}

function Empty() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 py-24 text-center">
      <span className="flex size-9 items-center justify-center rounded-full bg-sky-500/10 text-sky-500">
        <MessageCircle className="size-4" />
      </span>
      <p className="text-sm font-medium">What should we work on?</p>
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
  newest,
  details,
  cacheExpiresAt,
  stopping,
  concepts,
  conceptsByJob,
  onSelectConcept,
  onOpenConcepts,
  onSecretStored,
  onEditPrompt,
  onRetry,
}: {
  turn: ConversationTurn;
  conversation: string;
  carded: ReadonlySet<string>;
  newest: boolean;
  /** Show the turn's details line. */
  details?: boolean;
  /** When the conversation's prompt cache runs out: its countdown, on the
   *  newest turn's details line. */
  cacheExpiresAt?: string;
  stopping?: boolean;
  concepts?: readonly ConceptPill[];
  conceptsByJob?: ReadonlyMap<string, ConceptPill[]>;
  onSelectConcept: (refId: string, name: string, peer?: string) => void;
  /** Every Concept the conversation read, in the artifacts panel. */
  onOpenConcepts: () => void;
  onSecretStored?: (prompt: string, model: string) => Promise<void>;
  onEditPrompt?: (prompt: string) => void;
  /** Send this turn's message again, on the conversation's agent. */
  onRetry?: (prompt: string) => Promise<unknown>;
}) {
  const working = inFlight(turn.status);
  // Its coding agent is not signed in: how to sign in, and on the newest
  // turn the message again — its words back in the composer when it had files.
  const signIn = turn.status === "error" ? signInOf(turn.error) : null;
  const prompt = newest && !turn.wake ? turn.prompt : undefined;
  const files = !!turn.attachments?.length;
  // A secret the reply asks for (its name checked by strut's `replyOf`): a
  // masked box on the newest turn only, where the viewer can reply here —
  // not someone else's read as an admin, nor a host's (a tribe's), which is
  // continued there and refuses the turn naming it.
  const secret = onSecretStored && newest && turn.status === "success" ? turn.secret : undefined;
  const runs = useMemo(() => turnRuns(turn), [turn]);
  const silent = silentReply(turn.text);
  const threadPrs = useContext(ThreadPrs);
  // The job a pull request in the reply came from: the one a wake woke on,
  // or the only one the turn started.
  const prJob = turn.wake && turn.wake !== true ? turn.wake.job : turn.jobs.length === 1 ? turn.jobs[0]!.job : undefined;
  const { delivered, own } = useMemo(() => turnDeliverables(turn), [turn]);
  // A pull request shows once in the thread, in the newest turn naming it.
  const shownHere = ({ artifact }: Shown) => {
    const pr = prOf(artifact);
    return !pr || threadPrs.get(prKey(pr)) === turn.runId;
  };
  const card = ({ artifact, job }: Shown, open?: boolean) => {
    const from = job ?? prJob;
    return <ArtifactCard key={`${job ?? ""}:${artifact.id}`} artifact={artifact} runs={runs} conversation={conversation} defaultOpen={!!open} {...(from ? { job: from } : {})} />;
  };
  return (
    <div className="flex flex-col gap-2" data-testid="turn" data-run-id={turn.runId} data-status={turn.status}>
      {turn.wake ? (
        !wakeCarded(turn.wake, carded) && <WakeLine wake={turn.wake} />
      ) : (
        <div className="flex flex-col items-end gap-1.5">
          {turn.prompt && (
            <div data-chat-bubble="you" className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl bg-primary px-3 py-2 text-sm text-primary-foreground shadow-sm">
              {turn.prompt}
            </div>
          )}
          {details && turn.prompt && <CopyButton text={turn.prompt} label="Copy message" className="-my-1 size-5 [&_svg]:size-3" />}
          {turn.attachments?.length ? <TurnAttachments files={turn.attachments} workflow={turn.workflow} runId={turn.runId} /> : null}
        </div>
      )}
      {working && (
        <div className="flex items-center gap-2 rounded-lg border bg-card px-3 py-2.5" data-testid="working-card">
          <Loader2 className="size-3.5 animate-spin text-sky-600" />
          <span className="text-sm font-medium">{stopping || turn.status === "cancelling" ? "Stopping…" : "Jamie is working on it"}</span>
        </div>
      )}
      {!working && turn.text && !silent && (
        <div data-chat-bubble="assistant" className="group/reply relative rounded-2xl bg-muted/40 py-2 pl-3 pr-8 shadow-sm">
          {/* The question shows once, in the ask box below. */}
          <Markdown text={withoutAsk(turn.text, turn.ask)} />
          <CopyButton text={turn.text} label="Copy reply" className="absolute right-1 top-1 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/reply:opacity-100" />
        </div>
      )}
      {!working && turn.ask && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2">
          <Markdown text={turn.ask} />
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
      {concepts && concepts.length > 0 && <ConceptStrip concepts={concepts} onSelect={onSelectConcept} onShowAll={onOpenConcepts} />}
      {turn.jobs.map((j) => (
        <JobCard
          key={`${j.job}:${j.runId}`}
          job={j.job}
          runId={j.runId}
          {...(j.workflow ? { workflow: j.workflow } : {})}
          conversation={conversation}
          {...(conceptsByJob?.get(j.runId) ? { concepts: conceptsByJob.get(j.runId) } : {})}
          onSelectConcept={onSelectConcept}
          onOpenConcepts={onOpenConcepts}
        />
      ))}
      {/* A card a newer one replaced while it waited is gone: the newer one says it all. */}
      {turn.proposals
        .filter((p) => !p.replacedBy)
        .map((p) => (
          <ProposalCard key={p.id} brief={p} />
        ))}
      <Deliverables items={own.filter(shownHere)} runs={runs} card={card} />
      {details && turn.details && (
        <DetailsLine details={turn.details} cacheExpiresAt={working ? undefined : cacheExpiresAt} {...(!working && turn.text && !silent ? { text: turn.text } : {})} />
      )}
    </div>
  );
}

/** A turn's details, one muted line: time · model · effort · duration ·
 *  tokens · cost · tool calls (by tool on hover), given `text` a copy of the
 *  whole reply, and on the right, given `cacheExpiresAt`, what is left of the
 *  conversation's prompt cache. */
function DetailsLine({ details, text, cacheExpiresAt }: { details: TurnDetails; text?: string; cacheExpiresAt?: string }) {
  const { timeZone } = useHost();
  const tools = toolCalls(details.tools);
  return (
    <div className="flex items-baseline gap-2 px-1 text-[11px] tabular-nums text-muted-foreground">
      <p className="min-w-0" data-testid="turn-details" title={details.startedAt}>
        {detailParts(details, timeZone).join(" · ")}
        {tools && (
          <>
            {" · "}
            <span title={tools.byTool} className="cursor-help underline decoration-dotted underline-offset-2">
              {tools.label}
            </span>
          </>
        )}
      </p>
      {text && <CopyButton text={text} label="Copy reply" className="-my-1 size-5 self-center [&_svg]:size-3" />}
      {cacheExpiresAt && <CacheCountdown expiresAt={cacheExpiresAt} />}
    </div>
  );
}

/** What is left of the conversation's prompt cache, counting down to
 *  "Cache expired", from when its effort may be chosen again. */
function CacheCountdown({ expiresAt }: { expiresAt: string }) {
  const now = useClock(expiresAt);
  return (
    <span
      className="ml-auto shrink-0 opacity-70"
      data-testid="cache-countdown"
      title={`The prompt cache runs out at ${new Date(expiresAt).toLocaleTimeString()}; after that the effort can be changed.`}
    >
      {cacheCountdown(expiresAt, now)}
    </span>
  );
}

/** Every job a wake woke on has its card in the thread, whose pill already
 *  says it ended; a decided proposal's card is in the thread, saying so. */
function wakeCarded(wake: WakeMark | true, carded: ReadonlySet<string>): boolean {
  return wake !== true && [wake, ...(wake.also ?? [])].every((w) => w.proposal !== undefined || (w.job !== undefined && carded.has(w.job)));
}

/** A wake on a job the thread has no card for (a host's, another strut's):
 *  it ended, and the assistant says what came of it. */
function WakeLine({ wake }: { wake: WakeMark | true }) {
  const jobs = wake === true ? [] : [wake, ...(wake.also ?? [])].filter((w) => w.proposal === undefined);
  const first = jobs[0];
  const job = useJob(first?.job ?? "", false);
  const more = Math.max(jobs.length - 1, 0);
  const name = first ? (job.data?.title ?? first.job) : "A job";
  return (
    <div className={cn("flex items-center gap-1.5 px-1 text-xs text-muted-foreground")} data-testid="wake-line">
      <Zap className="size-3 text-amber-500" />
      <span className="truncate">
        {name}
        {more ? ` and ${more} more` : ""}
        {first?.peer ? ` on @${first.peer}` : ""} finished
      </span>
    </div>
  );
}
