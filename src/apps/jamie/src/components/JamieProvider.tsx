// Shared state and transport configuration for embedded Jamie instances
// (`JamieEmbed`, `JamieDock`). A host app may wrap its tree in `JamieProvider`
// and drive session selection or dock open/close state from anywhere via
// `useJamieEmbed()`, or mount `JamieEmbed` / `JamieDock` directly without one.
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useStrutClient } from "@strut/kit";
import { TooltipProvider } from "@/components/ui/tooltip";
import { defaultJamieTransport, type JamieTransport } from "../hooks";
import { newAppSessionId, newConversationId } from "../lib/chat";
import { ViewerContext, useViewer } from "../viewer";

export interface JamieEmbedContextValue {
  /** Active conversation session id (null before one is chosen/created). */
  session: string | null;
  /** True when `session` is a brand-new local draft with no turns yet. */
  draft: boolean;
  /** Transport mode: `"first-party"` in `strut/jamie`, `"app"` in package apps. */
  transport: JamieTransport;
  /** Open/collapsed state for `JamieDock`. */
  open: boolean;
  setOpen: (open: boolean) => void;
  toggle: () => void;
  /** Graph node ref_id linked on the draft's first turn, if any. */
  about?: string;
  /** Extra host-app context merged into `turnContext(...)` on every turn. */
  context?: Record<string, unknown>;
  /** Switch to a specific session id. */
  selectSession: (session: string | null, opts?: { draft?: boolean; about?: string }) => void;
  /** Start a fresh draft session and make it active; returns the new id. */
  startNewSession: (opts?: { about?: string; prefix?: string }) => string;
  /** Called by `JamieEmbed` once a draft's first turn is launched. */
  markStarted: (session: string) => void;
}

const JamieEmbedContext = createContext<JamieEmbedContextValue | null>(null);

export interface JamieProviderProps {
  children: ReactNode;
  /** Controlled session id. Omit to manage session state inside the provider. */
  session?: string | null;
  /** Initial session id when uncontrolled. */
  defaultSession?: string;
  /** Controlled draft flag (when `session` is controlled). */
  draft?: boolean;
  /** Initial draft flag when uncontrolled (defaults to `true` when no `defaultSession` is given). */
  defaultDraft?: boolean;
  /** Fired whenever the active session changes. */
  onSessionChange?: (session: string | null) => void;
  /** Controlled open state for `JamieDock`. */
  open?: boolean;
  /** Initial open state for `JamieDock` when uncontrolled (default `false`). */
  defaultOpen?: boolean;
  /** Fired whenever `open` changes. */
  onOpenChange?: (open: boolean) => void;
  /** Override auto-detected transport (`"first-party"` in `strut/jamie`, `"app"` elsewhere). */
  transport?: JamieTransport;
  /** Optional graph node ref_id linked on a new draft's first turn. */
  about?: string;
  /** Extra host-app context merged into `turnContext(...)` on every turn. */
  context?: Record<string, unknown>;
  /** Optional viewer id (useful in first-party or custom hosts). */
  viewer?: string;
  /** Prefix for auto-generated app-scoped session ids (default `"chat"`). */
  sessionPrefix?: string;
}

export function JamieProvider({
  children,
  session: controlledSession,
  defaultSession,
  draft: controlledDraft,
  defaultDraft,
  onSessionChange,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  transport: explicitTransport,
  about: defaultAbout,
  context,
  viewer: explicitViewer,
  sessionPrefix = "chat",
}: JamieProviderProps) {
  const client = useStrutClient();
  const inheritedViewer = useViewer();
  const viewer = explicitViewer ?? inheritedViewer;
  const transport = explicitTransport ?? defaultJamieTransport(client.app?.name);

  const [uncontrolledSession, setUncontrolledSession] = useState<string | null>(() => {
    if (defaultSession !== undefined) return defaultSession;
    return transport === "first-party" && viewer ? newConversationId(viewer) : newAppSessionId(sessionPrefix);
  });
  const [uncontrolledDraft, setUncontrolledDraft] = useState<boolean>(() => defaultDraft ?? defaultSession === undefined);
  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(defaultOpen);
  const [activeAbout, setActiveAbout] = useState<string | undefined>(defaultAbout);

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
    },
    [controlledSession, controlledDraft, onSessionChange],
  );

  const startNewSession = useCallback(
    (opts?: { about?: string; prefix?: string }) => {
      const id = transport === "first-party" && viewer ? newConversationId(viewer) : newAppSessionId(opts?.prefix ?? sessionPrefix);
      selectSession(id, { draft: true, about: opts?.about });
      return id;
    },
    [transport, viewer, sessionPrefix, selectSession],
  );

  const markStarted = useCallback(
    (startedId: string) => {
      if (controlledDraft === undefined) setUncontrolledDraft(false);
      if (controlledSession === undefined && startedId !== uncontrolledSession) setUncontrolledSession(startedId);
    },
    [controlledDraft, controlledSession, uncontrolledSession],
  );

  const value = useMemo<JamieEmbedContextValue>(
    () => ({
      session,
      draft,
      transport,
      open,
      setOpen,
      toggle,
      ...(about ? { about } : {}),
      ...(context ? { context } : {}),
      selectSession,
      startNewSession,
      markStarted,
    }),
    [session, draft, transport, open, setOpen, toggle, about, context, selectSession, startNewSession, markStarted],
  );

  const inner = <TooltipProvider delayDuration={200}>{children}</TooltipProvider>;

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
