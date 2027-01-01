// strut/jamie (plans/jamie-app.md §5): the person's assistant — their
// conversations with the workspace's `orchestrator`, as Hive's org page
// draws them (`ChatsLayout`): the chat list beside the thread. The page
// opens on a new conversation; a row in the list or a deep link
// (`?app=strut/jamie&input=session%3D…`) opens an earlier one, and one with
// `about=<ref_id>` a new one about that node, which its first message links. A
// first-party app (src/apps/tools.ts `firstPartyApp`): it acts with its
// viewer's own rights. The thread always shows: wide, the list is docked
// beside it and folds away (remembered per viewer); narrow — a phone, or a
// host's side panel open beside the page — it is a drawer over the thread.
// Connect (the list's header) takes the thread's place until it is closed or
// a conversation is opened. The list offers it once `account/links` has
// answered, unless the host links Peel in its own settings (`jamieConnect`).
//
// The host's address follows the open conversation: opening one (or a new
// one) opens this page's own link to it, which a host takes in place — strut's
// UI and the page alone replace their address and tell a framing host
// (Stadeum), whose address bar follows — so a reload, a bookmark or a pasted
// address lands on the same chat. Whether it opens for someone else is the
// conversation's Share (./components/Share).
//
// An admin also has Everyone in the list (plans/jamie-app.md §2.3): anyone's
// conversation, opened as a reader. A link an admin may not read as
// themselves opens that way too, so their own address to it reloads. On one
// person's strut (`solo`, STRUT_SOLO) there is no one else's: neither.
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppLink, useAppState, useHost, useToolInput } from "@strut/kit";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { newConversationId, offersConnect } from "./lib/chat";
import { useConversationList, useDraftSweep, useLinks } from "./hooks";
import { ViewerContext } from "./viewer";
import { ChatList } from "./components/ChatList";
import { Thread } from "./components/Thread";
import { Connect, type Offer } from "./components/Connect";
import { NARROW, Notice, errorText } from "./components/bits";
import "./styles.css";

function useNarrow() {
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < NARROW);
  useEffect(() => {
    const on = () => setNarrow(window.innerWidth < NARROW);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  return narrow;
}

export default function App() {
  const list = useConversationList({});
  useDraftSweep();
  /** Read once at load, under Connect's own key: whether to offer it. */
  const connectOffered = offersConnect(useLinks(false).data);
  const viewer = list.data?.viewer;
  const input = useToolInput<{ session?: string; about?: string; proposal?: string }>();
  const host = useHost();
  const link = useAppLink();
  /** The conversation whose link the page last opened itself: when the host
   *  hands it back as the page's input, it is already open as it was. */
  const followed = useRef<string | null>(null);
  /** The host's address to this conversation (none: a new one). */
  const follow = useCallback(
    (id: string | null) => {
      followed.current = id;
      void host.openLink(link(id ? { session: id } : undefined)).catch(() => undefined);
    },
    [host, link],
  );
  const [active, setActive] = useState("");
  /** The open conversation is an admin's read as a reader (`everyone`):
   *  opened from Everyone, or a link they may not read as themselves. */
  const [everyone, setEveryone] = useState(false);
  /** A new conversation's id, before its first turn makes it one. */
  const [draft, setDraft] = useState<string | null>(null);
  /** The node a new conversation is about (a link's `about`): its first
   *  turn carries it, and strut links the conversation as it starts. */
  const [draftAbout, setDraftAbout] = useState<string | null>(null);
  const narrow = useNarrow();
  /** Wide: the person folded the list away. */
  const [listHidden, setListHidden] = useAppState<boolean>("chatsHidden", false);
  /** Temporarily folded while split-pane "For you" triage is open on wide screens. */
  const [triageSidebarHidden, setTriageSidebarHidden] = useState(false);
  const [sidebarMotion, setSidebarMotion] = useState(false);
  const sidebarMotionTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listHiddenRef = useRef(listHidden);
  listHiddenRef.current = listHidden;
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  /** Narrow: the drawer is open. */
  const [drawer, setDrawer] = useState(false);
  // Turning narrow (a panel opened beside the page) never covers the thread.
  useEffect(() => {
    if (narrow) {
      setDrawer(false);
      setTriageSidebarHidden(false);
    }
  }, [narrow]);
  useEffect(
    () => () => {
      if (sidebarMotionTimer.current) clearTimeout(sidebarMotionTimer.current);
    },
    [],
  );

  const onTriageChange = useCallback((open: boolean) => {
    if (narrowRef.current) return;
    if (open) {
      if (listHiddenRef.current) return;
      setSidebarMotion(true);
      setTriageSidebarHidden(true);
    } else {
      setTriageSidebarHidden((cur) => {
        if (!cur) return false;
        setSidebarMotion(true);
        return false;
      });
    }
    if (sidebarMotionTimer.current) clearTimeout(sidebarMotionTimer.current);
    sidebarMotionTimer.current = setTimeout(() => {
      setSidebarMotion(false);
      sidebarMotionTimer.current = null;
    }, 380);
  }, []);

  /** A proposal deep-linked via `?app=strut/jamie&input=proposal%3D<id>`. */
  const [focusProposal, setFocusProposal] = useState<string | null>(null);
  const inputProposalRef = useRef<string | undefined>(undefined);
  inputProposalRef.current = input?.proposal;
  const clearFocusProposal = useCallback(() => {
    setFocusProposal(null);
    if (inputProposalRef.current) follow(null);
  }, [follow]);

  // A deep link opens its conversation, as the viewer's own read; the page's
  // own link coming back keeps how it was opened.
  useEffect(() => {
    if (input?.session) {
      setDraft(null);
      setFocusProposal(null);
      setActive(input.session);
      if (input.session !== followed.current) setEveryone(false);
    }
  }, [input?.session]);

  // A deep link to a proposal opens New chat / "For you" triage focused on it.
  useEffect(() => {
    if (!input?.proposal) return;
    setActive("");
    setDraftAbout(null);
    setEveryone(false);
    setConnect(false);
    setDrawer(false);
    setFocusProposal(input.proposal);
  }, [input?.proposal]);

  // A link about a node opens a new conversation about it.
  useEffect(() => {
    if (!input?.about || !viewer) return;
    setActive("");
    setFocusProposal(null);
    setDraft(newConversationId(viewer));
    setDraftAbout(input.about);
    setEveryone(false);
  }, [input?.about, viewer]);

  // Nothing open: a new conversation. An earlier one opens only when the
  // person picks it or a link names it.
  useEffect(() => {
    if (active || draft || !viewer) return;
    setDraft(newConversationId(viewer));
  }, [active, draft, viewer]);

  /** A job to show in the open conversation: a click on it in the list. */
  const [focusJob, setFocusJob] = useState<{ job: string; at: number } | null>(null);
  /** Connect is open in the thread's place. */
  const [connect, setConnect] = useState(false);
  /** Connect's waiting link challenge, kept here so it outlives Connect
   *  closing: reopened, Connect shows it again and sees Peel's link. */
  const [linkOffer, setLinkOffer] = useState<Offer>(null);
  const open = (id: string, job?: string, asReader = false) => {
    setDraft(null);
    setDraftAbout(null);
    setFocusProposal(null);
    setActive(id);
    setEveryone(asReader);
    follow(id);
    setFocusJob(job ? { job, at: Date.now() } : null);
    setDrawer(false);
    setConnect(false);
    setSidebarMotion(false);
    setTriageSidebarHidden(false);
  };
  const newChat = () => {
    if (!viewer) return;
    setDraft(newConversationId(viewer));
    setDraftAbout(null);
    setFocusProposal(null);
    setEveryone(false);
    follow(null);
    setDrawer(false);
    setConnect(false);
    setSidebarMotion(false);
    setTriageSidebarHidden(false);
  };
  const session = draft ?? (active || null);
  const showList = narrow ? drawer : !listHidden;
  const sidebarCollapsed = !narrow && triageSidebarHidden;
  const hideList = () => {
    if (narrow) setDrawer(false);
    else {
      setSidebarMotion(false);
      setTriageSidebarHidden(false);
      setListHidden(true);
    }
  };
  const showListAgain = () => {
    if (narrow) setDrawer(true);
    else if (triageSidebarHidden && !listHidden) {
      setSidebarMotion(true);
      setTriageSidebarHidden(false);
      if (sidebarMotionTimer.current) clearTimeout(sidebarMotionTimer.current);
      sidebarMotionTimer.current = setTimeout(() => {
        setSidebarMotion(false);
        sidebarMotionTimer.current = null;
      }, 380);
    } else {
      setListHidden(false);
    }
  };

  return (
    <ViewerContext.Provider value={viewer}>
      <TooltipProvider delayDuration={200}>
      <div className="relative flex h-dvh w-full overflow-hidden bg-background text-foreground" data-testid="assistant">
        {showList && narrow && (
          <button type="button" aria-label="Hide chats" onClick={hideList} className="absolute inset-0 z-10 bg-black/40" data-testid="chats-scrim" />
        )}
        {showList && (
          <aside
            className={cn(
              "shrink-0 border-r",
              narrow ? "absolute inset-y-0 left-0 z-20 w-72 max-w-[85%] shadow-xl" : "isolate jamie-sidebar",
            )}
            data-testid="chats"
            data-triage-collapsed={sidebarCollapsed ? "true" : undefined}
            data-triage-motion={!narrow && sidebarMotion ? "true" : undefined}
            aria-hidden={sidebarCollapsed || undefined}
          >
            <div className={cn(!narrow && "jamie-sidebar-inner", narrow && "h-full")}>
              <ChatList
                active={draft ? null : active || null}
                onOpen={open}
                onNewChat={newChat}
                onHide={hideList}
                {...(connectOffered
                  ? {
                      onConnect: () => {
                        setConnect(true);
                        setDrawer(false);
                      },
                    }
                  : {})}
              />
            </div>
          </aside>
        )}
        <main className="isolate flex min-w-0 flex-1 flex-col">
          {list.isError && !list.data ? (
            <div className="p-6">
              <Notice tone="error">{errorText(list.error)}</Notice>
            </div>
          ) : connect ? (
            <Connect offer={linkOffer} setOffer={setLinkOffer} onClose={() => setConnect(false)} />
          ) : (
            <Thread
              session={session}
              draft={!!draft}
              conversations={list.data?.conversations ?? []}
              isAdmin={!!list.data?.admin}
              everyone={!draft && everyone}
              solo={!!list.data?.solo}
              {...(list.data?.admin && !list.data.solo ? { onReadAsAdmin: () => setEveryone(true) } : {})}
              {...(focusJob ? { focusJob } : {})}
              {...(focusProposal ? { focusProposal, onFocusProposalClear: clearFocusProposal } : {})}
              {...(draft && draftAbout ? { about: draftAbout } : {})}
              onStarted={(id) => {
                setDraftAbout(null);
                setFocusProposal(null);
                setDraft(null);
                setActive(id);
                setEveryone(false);
                follow(id);
              }}
              onOpen={(id, job) => open(id, job)}
              onTriageChange={onTriageChange}
              {...(showList && !sidebarCollapsed ? {} : { onShowList: showListAgain })}
            />
          )}
        </main>
      </div>
      </TooltipProvider>
    </ViewerContext.Provider>
  );
}
