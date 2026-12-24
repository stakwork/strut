// Embeddable Jamie thread surface (`import { JamieEmbed } from "strut/jamie"`).
// Supports the 3 core v1 layout modes (`full`, `left-sidebar` with
// `trigger="bottom-bar"`, and `right-drawer`), `dark` / `paper` themes,
// `showCanvas`, dynamic `place` / `context`, programmatic `ask` / `seed`,
// custom `renderCodeBlock` / `renderLink` slots, and `onProposalExpand` /
// `onTurnSettled` callbacks.
import { useCallback, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, History, MapPin, Maximize2, MessageCircle, PanelLeftClose, Plus, X } from "lucide-react";
import { useStrutClient } from "@strut/kit";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { defaultJamieTransport, type JamieTransport } from "../hooks";
import { newAppSessionId } from "../lib/chat";
import {
  normalizeJamiePlace,
  resolveJamieLayout,
  resolveJamieTrigger,
  type JamieLayout,
  type JamiePlace,
  type JamieTheme,
  type JamieThreadSummary,
  type JamieTrigger,
  type JamieTurnRequest,
} from "../lib/embed";
import type { ConversationTurn } from "../lib/types";
import { IconButton } from "./bits";
import { JamieSlotsContext, useJamieSlots, type JamieRenderSlots } from "./embed-slots";
import { Thread } from "./Thread";
import { useOptionalJamieEmbed } from "./JamieProvider";
import "../styles.css";

export interface JamieEmbedProps extends JamieRenderSlots {
  /** Controlled session id (overrides `JamieProvider` if passed). */
  session?: string | null;
  /** Alias for `session` (controlled thread switching). */
  thread?: string | null;
  /** Initial session id when uncontrolled and outside `JamieProvider`. */
  defaultSession?: string;
  /** Whether the session is a brand-new draft with no turns yet. */
  draft?: boolean;
  /** Override auto-detected transport (`"first-party"` in `strut/jamie`, `"app"` elsewhere). */
  transport?: JamieTransport;
  /** Core v1 layout mode: `"full"` (default), `"left-sidebar"`, or `"right-drawer"`. */
  layout?: JamieLayout;
  /** Trigger style when collapsed (`"bottom-bar"` default for `left-sidebar`, `"button"` for `right-drawer`). */
  trigger?: JamieTrigger;
  /** Visual theme: `"dark"` (real Jamie dark) or `"paper"` (warm parchment for Infinite Canvas). */
  theme?: JamieTheme;
  /** Controlled open/expanded state for `left-sidebar` and `right-drawer`. */
  open?: boolean;
  /** Initial open state when uncontrolled (default `true` for `full` / `right-drawer`, `false` for `left-sidebar`). */
  defaultOpen?: boolean;
  /** Fired when open/expanded state changes. */
  onOpenChange?: (open: boolean) => void;
  /** Optional close callback fired when the user collapses the sidebar/drawer. */
  onClose?: () => void;
  /** Panel width for `left-sidebar` or `right-drawer` (default `400`). */
  width?: number | string;
  /** Label on the compact trigger button when `trigger="button"` (default `"Ask Jamie"`). */
  triggerLabel?: string;
  /** Infinite Canvas integration flag: sends `showCanvas: true` in turn context. */
  showCanvas?: boolean;
  /** Graph node ref_id linked on a new draft's first turn. */
  about?: string;
  /** Dynamic location/context line sent with turns and rendered as a clean chip. */
  place?: string | JamiePlace | null;
  /** Extra host-app context merged into `turnContext(...)` on every turn. */
  context?: Record<string, unknown>;
  /** Known threads for the history toggle in `right-drawer` / `left-sidebar`. */
  threads?: readonly JamieThreadSummary[];
  /** Fired when the user picks a thread from the history switcher. */
  onThreadChange?: (threadId: string) => void;
  /** One-shot programmatic turn request (`ask` or `seed`). */
  request?: JamieTurnRequest | null;
  /** Fired when a turn transitions to a settled state. */
  onTurnSettled?: (turn: ConversationTurn, session: string) => void;
  /** Fallback header title (default `"Jamie"` when embedded). */
  title?: string;
  /** Optional composer placeholder override. */
  placeholder?: string;
  /** Show the thread header bar (default `true`). */
  showHeader?: boolean;
  /** Optional extra controls rendered at the right of the header. */
  headerActions?: ReactNode;
  /** Fired when a draft's first turn is launched. */
  onStarted?: (session: string) => void;
  /** Fired when opening another conversation. */
  onOpen?: (session: string, job?: string) => void;
  /** Prefix for auto-generated app-scoped session ids (default `"chat"`). */
  sessionPrefix?: string;
  className?: string;
}

export function JamieEmbed({
  session: propSession,
  thread: propThread,
  defaultSession,
  draft: propDraft,
  transport: propTransport,
  layout: propLayout,
  trigger: propTrigger,
  theme: propTheme,
  open: propOpen,
  defaultOpen,
  onOpenChange,
  onClose,
  width = 400,
  triggerLabel = "Ask Jamie",
  showCanvas: propShowCanvas,
  about: propAbout,
  place: propPlace,
  context: propContext,
  threads: propThreads,
  onThreadChange,
  request: propRequest,
  renderCodeBlock,
  renderLink,
  onProposalExpand,
  onTurnSettled: propOnTurnSettled,
  title,
  placeholder,
  showHeader = true,
  headerActions,
  onStarted: propOnStarted,
  onOpen: propOnOpen,
  sessionPrefix = "chat",
  className,
}: JamieEmbedProps) {
  const client = useStrutClient();
  const provider = useOptionalJamieEmbed();
  const inheritedSlots = useJamieSlots();

  const layout = resolveJamieLayout(propLayout, provider?.layout ?? "full");
  const trigger = resolveJamieTrigger(layout, propTrigger ?? (propLayout === undefined ? provider?.trigger : undefined));
  const theme = propTheme ?? provider?.theme;
  const showCanvas = propShowCanvas ?? provider?.showCanvas ?? false;
  const place = propPlace !== undefined ? propPlace : provider?.place;
  const placeInfo = useMemo(() => normalizeJamiePlace(place), [place]);
  const threads = propThreads ?? provider?.threads;

  const controlledSession = propSession !== undefined ? propSession : propThread;
  const [localSession, setLocalSession] = useState<string>(() => defaultSession ?? newAppSessionId(sessionPrefix));
  const [localDraft, setLocalDraft] = useState<boolean>(() => defaultSession === undefined);
  const [localOpen, setLocalOpen] = useState<boolean>(() => defaultOpen ?? layout !== "left-sidebar");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [barText, setBarText] = useState("");
  const [localRequest, setLocalRequest] = useState<JamieTurnRequest | null>(null);
  const barSeq = useRef(0);

  const transport: JamieTransport = propTransport ?? provider?.transport ?? defaultJamieTransport(client.app?.name);
  const session = controlledSession !== undefined ? controlledSession : provider ? provider.session : localSession;
  const draft =
    propDraft !== undefined
      ? propDraft
      : controlledSession !== undefined
        ? false
        : provider
          ? provider.draft
          : localDraft;
  const open = layout === "full" ? true : propOpen !== undefined ? propOpen : provider ? provider.open : localOpen;
  const about = propAbout ?? provider?.about;
  const extraContext = provider?.context || propContext ? { ...(provider?.context ?? {}), ...(propContext ?? {}) } : undefined;
  const onTurnSettled = propOnTurnSettled ?? provider?.onTurnSettled;
  const pendingRequest = propRequest ?? localRequest ?? provider?.pendingRequest ?? null;

  const setOpen = useCallback(
    (next: boolean) => {
      if (propOpen === undefined) {
        if (provider) provider.setOpen(next);
        else setLocalOpen(next);
      }
      onOpenChange?.(next);
    },
    [propOpen, provider, onOpenChange],
  );

  const handleClose = useCallback(() => {
    setOpen(false);
    setHistoryOpen(false);
    onClose?.();
  }, [setOpen, onClose]);

  const handleStarted = useCallback(
    (id: string) => {
      if (controlledSession === undefined) {
        if (provider) provider.markStarted(id);
        else setLocalDraft(false);
      }
      propOnStarted?.(id);
    },
    [controlledSession, provider, propOnStarted],
  );

  const handleOpen = useCallback(
    (id: string, job?: string) => {
      if (controlledSession === undefined) {
        if (provider) provider.selectSession(id, { draft: false });
        else {
          setLocalSession(id);
          setLocalDraft(false);
        }
      }
      onThreadChange?.(id);
      propOnOpen?.(id, job);
      setHistoryOpen(false);
    },
    [controlledSession, provider, onThreadChange, propOnOpen],
  );

  const handleNewChat = useCallback(() => {
    if (provider && controlledSession === undefined) {
      provider.startNewSession();
    } else if (controlledSession === undefined) {
      setLocalSession(newAppSessionId(sessionPrefix));
      setLocalDraft(true);
    }
    setHistoryOpen(false);
  }, [provider, controlledSession, sessionPrefix]);

  const handleRequestConsumed = useCallback(
    (id: string) => {
      setLocalRequest((cur) => (cur?.id === id ? null : cur));
      provider?.consumeRequest(id);
    },
    [provider],
  );

  const handleBottomBarSubmit = useCallback(
    (e: FormEvent) => {
      e.preventDefault();
      const text = barText.trim();
      if (!text) {
        setOpen(true);
        return;
      }
      setBarText("");
      if (provider) {
        provider.ask(text, { ...(session ? { session } : {}), open: true });
      } else {
        setOpen(true);
        setLocalRequest({
          id: `bar-${++barSeq.current}-${Date.now()}`,
          kind: "ask",
          prompt: text,
          ...(session ? { session } : {}),
        });
      }
    },
    [barText, provider, session, setOpen],
  );

  const mergedSlots = useMemo<JamieRenderSlots>(
    () => ({
      renderCodeBlock: renderCodeBlock ?? inheritedSlots.renderCodeBlock,
      renderLink: renderLink ?? inheritedSlots.renderLink,
      onProposalExpand: onProposalExpand ?? inheritedSlots.onProposalExpand,
    }),
    [renderCodeBlock, renderLink, onProposalExpand, inheritedSlots],
  );

  const themeAttrs = {
    ...(theme ? { "data-jamie-theme": theme } : {}),
  };
  const themeClass = theme === "dark" ? "dark" : undefined;

  const wrap = (node: ReactNode) => {
    const withSlots = <JamieSlotsContext.Provider value={mergedSlots}>{node}</JamieSlotsContext.Provider>;
    return provider ? withSlots : <TooltipProvider delayDuration={200}>{withSlots}</TooltipProvider>;
  };

  // Collapsed state for `left-sidebar` and `right-drawer`
  if (!open) {
    if (trigger === "none") return null;
    if (trigger === "bottom-bar") {
      return wrap(
        <div
          {...themeAttrs}
          data-testid="jamie-bottom-bar"
          data-layout={layout}
          className={cn(
            "jamie-bottom-bar pointer-events-auto flex w-full max-w-xl items-center gap-2 rounded-2xl border bg-background/95 px-3 py-2 text-foreground backdrop-blur",
            themeClass,
            className,
          )}
        >
          {placeInfo && (
            <span
              data-testid="jamie-place-chip"
              className="hidden max-w-[180px] shrink-0 items-center gap-1 rounded-full border bg-muted/70 px-2.5 py-1 text-xs text-muted-foreground sm:inline-flex"
              title={placeInfo.line}
            >
              <MapPin className="size-3 shrink-0" />
              <span className="truncate font-medium text-foreground">{placeInfo.label}</span>
            </span>
          )}
          <form onSubmit={handleBottomBarSubmit} className="flex min-w-0 flex-1 items-center gap-1.5">
            <input
              type="text"
              value={barText}
              onChange={(e) => setBarText(e.target.value)}
              placeholder={placeholder ?? "Ask Jamie…"}
              data-testid="jamie-bottom-bar-input"
              className="h-8 min-w-0 flex-1 rounded-full border bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
            {barText.trim() && (
              <button
                type="submit"
                aria-label="Send to Jamie"
                data-testid="jamie-bottom-bar-send"
                className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground transition-opacity hover:opacity-90"
              >
                <ArrowUp className="size-4" />
              </button>
            )}
          </form>
          <button
            type="button"
            onClick={() => setOpen(true)}
            data-testid="jamie-expand-btn"
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border bg-muted/60 px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted"
          >
            <Maximize2 className="size-3" />
            <span>Full chat</span>
          </button>
        </div>,
      );
    }
    return wrap(
      <button
        type="button"
        onClick={() => setOpen(true)}
        {...themeAttrs}
        data-testid="jamie-dock-trigger"
        data-layout={layout}
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full border bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-muted",
          themeClass,
          className,
        )}
      >
        <MessageCircle className="size-3.5" />
        <span>{triggerLabel}</span>
      </button>,
    );
  }

  const widthStyle = typeof width === "number" ? `${width}px` : width;
  const hasHistory = !!threads && threads.length > 0;

  const builtInActions =
    layout === "full" ? (
      headerActions
    ) : (
      <>
        {headerActions}
        {hasHistory && (
          <IconButton
            label={historyOpen ? "Hide history" : "Chat history"}
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <History />
          </IconButton>
        )}
        {controlledSession === undefined && (
          <IconButton label="New chat" onClick={handleNewChat}>
            <Plus />
          </IconButton>
        )}
        <IconButton
          label={layout === "left-sidebar" ? "Collapse to bottom bar" : "Close Jamie"}
          onClick={handleClose}
        >
          {layout === "left-sidebar" ? <PanelLeftClose /> : <X />}
        </IconButton>
      </>
    );

  const threadBody = (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      {historyOpen && hasHistory && (
        <div
          data-testid="jamie-history-list"
          className="border-b bg-muted/40 px-2 py-2"
        >
          <div className="mb-1 px-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            Threads
          </div>
          <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
            {threads!.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => handleOpen(t.id)}
                data-active={t.id === session ? "true" : undefined}
                className={cn(
                  "flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors",
                  t.id === session ? "bg-accent font-medium text-accent-foreground" : "text-foreground hover:bg-muted",
                )}
              >
                <span className="truncate">{t.title || "Untitled"}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <Thread
          session={session}
          draft={draft}
          transport={transport}
          about={about}
          extraContext={extraContext}
          place={place}
          showCanvas={showCanvas}
          onTurnSettled={onTurnSettled}
          pendingRequest={pendingRequest}
          onRequestConsumed={handleRequestConsumed}
          title={title ?? (transport === "app" ? "Jamie" : undefined)}
          placeholder={placeholder}
          showHeader={showHeader}
          headerActions={builtInActions}
          onStarted={handleStarted}
          onOpen={handleOpen}
        />
      </div>
    </div>
  );

  if (layout === "left-sidebar") {
    return wrap(
      <aside
        {...themeAttrs}
        style={{ width: widthStyle }}
        data-testid="jamie-left-sidebar"
        data-layout="left-sidebar"
        className={cn(
          "jamie-left-sidebar flex h-full min-h-0 shrink-0 flex-col overflow-hidden rounded-2xl border bg-background text-foreground",
          themeClass,
          className,
        )}
      >
        {threadBody}
      </aside>,
    );
  }

  if (layout === "right-drawer") {
    return wrap(
      <aside
        {...themeAttrs}
        style={{ width: widthStyle }}
        data-testid="jamie-right-drawer"
        data-layout="right-drawer"
        className={cn(
          "jamie-right-drawer flex h-full min-h-0 shrink-0 flex-col overflow-hidden border-l bg-background text-foreground",
          themeClass,
          className,
        )}
      >
        {threadBody}
      </aside>,
    );
  }

  return wrap(
    <div
      {...themeAttrs}
      data-testid="jamie-embed"
      data-layout="full"
      className={cn(
        "flex h-full min-h-0 w-full flex-col overflow-hidden bg-background text-foreground",
        themeClass,
        className,
      )}
    >
      {threadBody}
    </div>,
  );
}
