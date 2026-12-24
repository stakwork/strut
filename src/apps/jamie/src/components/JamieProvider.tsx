// Shared state, layout/theme configuration, programmatic `ask`/`seed`, and
// render slots for embedded Jamie instances (`JamieEmbed`, `JamieDock`).
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { useStrutClient } from "@strut/kit";
import { TooltipProvider } from "@/components/ui/tooltip";
import { defaultJamieTransport, type JamieTransport } from "../hooks";
import { newAppSessionId, newConversationId } from "../lib/chat";
import {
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
import { ViewerContext, useViewer } from "../viewer";
import { JamieSlotsContext, type JamieRenderSlots } from "./embed-slots";

export interface JamieAskOptions {
  /** Override the target session id (defaults to active session). */
  session?: string;
  /** Extra context merged into this turn alone. */
  context?: Record<string, unknown>;
  /** Graph node ref_id to link when starting a new session. */
  about?: string;
  /** Open the dock/sidebar if collapsed (default `true`). */
  open?: boolean;
}

export interface JamieSeedOptions extends JamieAskOptions {
  /** Prefix used when generating a fresh session id (when `session` is omitted). */
  prefix?: string;
}

export interface JamieEmbedContextValue {
  /** Active conversation session id (null before one is chosen/created). */
  session: string | null;
  /** Alias for `session` (controlled thread switching). */
  thread: string | null;
  /** True when `session` is a brand-new local draft with no turns yet. */
  draft: boolean;
  /** Transport mode: `"first-party"` in `strut/jamie`, `"app"` in package apps. */
  transport: JamieTransport;
  /** Active v1 layout mode (`"full" | "left-sidebar" | "right-drawer"`). */
  layout: JamieLayout;
  /** Trigger style when collapsed (`"none" | "button" | "bottom-bar"`). */
  trigger: JamieTrigger;
  /** Active visual theme (`"dark" | "paper"`), if set. */
  theme?: JamieTheme;
  /** Infinite Canvas integration flag. */
  showCanvas: boolean;
  /** Open/collapsed state for `JamieDock` / `left-sidebar` / `right-drawer`. */
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  /** Graph node ref_id linked on the draft's first turn, if any. */
  about?: string;
  /** Dynamic location/context line rendered as a chip and sent with turns. */
  place?: string | JamiePlace | null;
  /** Extra host-app context merged into `turnContext(...)` on every turn. */
  context?: Record<string, unknown>;
  /** Optional list of known threads for the history switcher. */
  threads?: readonly JamieThreadSummary[];
  /** Pending one-shot programmatic turn (`ask` or `seed`), if any. */
  pendingRequest: JamieTurnRequest | null;
  /** Mark a pending programmatic turn as dispatched. */
  consumeRequest: (id: string) => void;
  /** Switch to a specific session/thread id. */
  selectSession: (session: string | null, opts?: { draft?: boolean; about?: string }) => void;
  /** Start a fresh draft session and make it active; returns the new id. */
  startNewSession: (opts?: { about?: string; prefix?: string }) => string;
  /** Programmatically send a one-shot turn on the active (or specified) thread. */
  ask: (prompt: string, opts?: JamieAskOptions) => string;
  /** Programmatically start (or switch to) a thread and send a one-shot initial turn. */
  seed: (prompt: string, opts?: JamieSeedOptions) => string;
  /** Called by `JamieEmbed` once a draft's first turn is launched. */
  markStarted: (session: string) => void;
  /** Callback fired when a turn transitions to a settled state. */
  onTurnSettled?: (turn: ConversationTurn, session: string) => void;
}

const JamieEmbedContext = createContext<JamieEmbedContextValue | null>(null);

export interface JamieProviderProps extends JamieRenderSlots {
  children: ReactNode;
  /** Controlled session id. Omit to manage session state inside the provider. */
  session?: string | null;
  /** Alias for `session` (controlled thread switching). */
  thread?: string | null;
  /** Initial session id when uncontrolled. */
  defaultSession?: string;
  /** Controlled draft flag (when `session` is controlled). */
  draft?: boolean;
  /** Initial draft flag when uncontrolled (defaults to `true` when no `defaultSession` is given). */
  defaultDraft?: boolean;
  /** Fired whenever the active session changes. */
  onSessionChange?: (session: string | null) => void;
  /** Alias for `onSessionChange`. */
  onThreadChange?: (thread: string | null) => void;
  /** Controlled open state for `JamieDock` / sidebar / drawer. */
  open?: boolean;
  /** Initial open state when uncontrolled (default `false`). */
  defaultOpen?: boolean;
  /** Fired whenever `open` changes. */
  onOpenChange?: (open: boolean) => void;
  /** Core v1 layout mode (default `"full"`). */
  layout?: JamieLayout;
  /** Trigger style when collapsed (`"bottom-bar"` default for `left-sidebar`, `"button"` for `right-drawer`). */
  trigger?: JamieTrigger;
  /** Theme (`"dark"` or warm parchment `"paper"`). */
  theme?: JamieTheme;
  /** Infinite Canvas integration flag. */
  showCanvas?: boolean;
  /** Override auto-detected transport (`"first-party"` in `strut/jamie`, `"app"` elsewhere). */
  transport?: JamieTransport;
  /** Optional graph node ref_id linked on a new draft's first turn. */
  about?: string;
  /** Dynamic location/context line sent with turns and rendered as a clean chip. */
  place?: string | JamiePlace | null;
  /** Extra host-app context merged into `turnContext(...)` on every turn. */
  context?: Record<string, unknown>;
  /** Optional thread list for the history switcher. */
  threads?: readonly JamieThreadSummary[];
  /** Callback fired when a turn transitions to a settled state. */
  onTurnSettled?: (turn: ConversationTurn, session: string) => void;
  /** Optional viewer id (useful in first-party or custom hosts). */
  viewer?: string;
  /** Prefix for auto-generated app-scoped session ids (default `"chat"`). */
  sessionPrefix?: string;
}

export function JamieProvider({
  children,
  session: controlledSessionProp,
  thread: controlledThreadProp,
  defaultSession,
  draft: controlledDraft,
  defaultDraft,
  onSessionChange,
  onThreadChange,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  layout: layoutProp,
  trigger: triggerProp,
  theme,
  showCanvas = false,
  transport: explicitTransport,
  about: defaultAbout,
  place,
  context,
  threads,
  renderCodeBlock,
  renderLink,
  onProposalExpand,
  onTurnSettled,
  viewer: explicitViewer,
  sessionPrefix = "chat",
}: JamieProviderProps) {
  const client = useStrutClient();
  const inheritedViewer = useViewer();
  const viewer = explicitViewer ?? inheritedViewer;
  const transport = explicitTransport ?? defaultJamieTransport(client.app?.name);
  const layout = resolveJamieLayout(layoutProp, "full");
  const trigger = resolveJamieTrigger(layout, triggerProp);

  const controlledSession = controlledSessionProp !== undefined ? controlledSessionProp : controlledThreadProp;

  const [uncontrolledSession, setUncontrolledSession] = useState<string | null>(() => {
    if (defaultSession !== undefined) return defaultSession;
    return transport === "first-party" && viewer ? newConversationId(viewer) : newAppSessionId(sessionPrefix);
  });
  const [uncontrolledDraft, setUncontrolledDraft] = useState<boolean>(() => defaultDraft ?? defaultSession === undefined);
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(defaultOpen);
  const [activeAbout, setActiveAbout] = useState<string | undefined>(defaultAbout);
  const [pendingRequest, setPendingRequest] = useState<JamieTurnRequest | null>(null);
  const reqSeq = useRef(0);

  const session = controlledSession !== undefined ? controlledSession : uncontrolledSession;
  const draft = controlledDraft !== undefined ? controlledDraft : uncontrolledDraft;
  const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const about = activeAbout ?? defaultAbout;

  const setOpen = useCallback(
    (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlledOpen, onOpenChange],
  );

  const toggle = useCallback(() => setOpen(!open), [open, setOpen]);

  const selectSession = useCallback(
    (next: string | null, opts?: { draft?: boolean; about?: string }) => {
      if (controlledSession === undefined) setUncontrolledSession(next);
      if (controlledDraft === undefined) setUncontrolledDraft(opts?.draft ?? false);
      if (opts && "about" in opts) setActiveAbout(opts.about);
      onSessionChange?.(next);
      onThreadChange?.(next);
    },
    [controlledSession, controlledDraft, onSessionChange, onThreadChange],
  );

  const startNewSession = useCallback(
    (opts?: { about?: string; prefix?: string }) => {
      const id = transport === "first-party" && viewer ? newConversationId(viewer) : newAppSessionId(opts?.prefix ?? sessionPrefix);
      selectSession(id, { draft: true, about: opts?.about });
      return id;
    },
    [transport, viewer, sessionPrefix, selectSession],
  );

  const ask = useCallback(
    (prompt: string, opts?: JamieAskOptions) => {
      const target = opts?.session ?? session ?? startNewSession({ about: opts?.about });
      if (opts?.session && opts.session !== session) selectSession(opts.session, { draft: false, ...(opts.about ? { about: opts.about } : {}) });
      if (opts?.open !== false) setOpen(true);
      const id = `ask-${++reqSeq.current}-${Date.now()}`;
      setPendingRequest({
        id,
        kind: "ask",
        prompt,
        session: target,
        ...(opts?.context ? { context: opts.context } : {}),
        ...(opts?.about ? { about: opts.about } : {}),
      });
      return target;
    },
    [session, startNewSession, selectSession, setOpen],
  );

  const seed = useCallback(
    (prompt: string, opts?: JamieSeedOptions) => {
      const target = opts?.session ?? (transport === "first-party" && viewer ? newConversationId(viewer) : newAppSessionId(opts?.prefix ?? sessionPrefix));
      selectSession(target, { draft: !opts?.session, ...(opts?.about ? { about: opts.about } : {}) });
      if (opts?.open !== false) setOpen(true);
      const id = `seed-${++reqSeq.current}-${Date.now()}`;
      setPendingRequest({
        id,
        kind: "seed",
        prompt,
        session: target,
        ...(opts?.context ? { context: opts.context } : {}),
        ...(opts?.about ? { about: opts.about } : {}),
      });
      return target;
    },
    [transport, viewer, sessionPrefix, selectSession, setOpen],
  );

  const consumeRequest = useCallback((id: string) => {
    setPendingRequest((cur) => (cur?.id === id ? null : cur));
  }, []);

  const markStarted = useCallback(
    (startedId: string) => {
      if (controlledDraft === undefined) setUncontrolledDraft(false);
      if (controlledSession === undefined && startedId !== uncontrolledSession) setUncontrolledSession(startedId);
    },
    [controlledDraft, controlledSession, uncontrolledSession],
  );

  const slots = useMemo<JamieRenderSlots>(
    () => ({ renderCodeBlock, renderLink, onProposalExpand }),
    [renderCodeBlock, renderLink, onProposalExpand],
  );

  const value = useMemo<JamieEmbedContextValue>(
    () => ({
      session,
      thread: session,
      draft,
      transport,
      layout,
      trigger,
      ...(theme ? { theme } : {}),
      showCanvas,
      open,
      setOpen,
      toggle,
      ...(about ? { about } : {}),
      ...(place !== undefined ? { place } : {}),
      ...(context ? { context } : {}),
      ...(threads ? { threads } : {}),
      pendingRequest,
      consumeRequest,
      selectSession,
      startNewSession,
      ask,
      seed,
      markStarted,
      ...(onTurnSettled ? { onTurnSettled } : {}),
    }),
    [session, draft, transport, layout, trigger, theme, showCanvas, open, setOpen, toggle, about, place, context, threads, pendingRequest, consumeRequest, selectSession, startNewSession, ask, seed, markStarted, onTurnSettled],
  );

  const inner = (
    <JamieSlotsContext.Provider value={slots}>
      <TooltipProvider delayDuration={200}>{children}</TooltipProvider>
    </JamieSlotsContext.Provider>
  );

  return (
    <JamieEmbedContext.Provider value={value}>
      {explicitViewer !== undefined ? <ViewerContext.Provider value={explicitViewer}>{inner}</ViewerContext.Provider> : inner}
    </JamieEmbedContext.Provider>
  );
}

/** Read the nearest `JamieProvider` state; throws if called outside one. */
export function useJamieEmbed(): JamieEmbedContextValue {
  const ctx = useContext(JamieEmbedContext);
  if (!ctx) throw new Error("useJamieEmbed() must be used inside a <JamieProvider>");
  return ctx;
}

/** Read the nearest `JamieProvider` state, or null when mounted standalone. */
export function useOptionalJamieEmbed(): JamieEmbedContextValue | null {
  return useContext(JamieEmbedContext);
}
