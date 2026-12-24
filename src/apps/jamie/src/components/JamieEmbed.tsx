// Embeddable Jamie thread surface (`import { JamieEmbed } from "strut/jamie"`).
// Renders the exact same unified `Thread` engine — Composer, JobCard,
// ProposalCard, ArtifactCard, Deliverables, SecretBox, SignInCard, and
// animations — using first-party `conversation/*` in standalone `strut/jamie`
// and app-scoped live `conversation/get { scope: "app", wait }` when embedded
// in a package app.
import { useCallback, useState, type ReactNode } from "react";
import { useStrutClient } from "@strut/kit";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { defaultJamieTransport, type JamieTransport } from "../hooks";
import { newAppSessionId } from "../lib/chat";
import { Thread } from "./Thread";
import { useOptionalJamieEmbed } from "./JamieProvider";
import "../styles.css";

export interface JamieEmbedProps {
  /** Controlled session id (overrides `JamieProvider` if passed). */
  session?: string | null;
  /** Initial session id when uncontrolled and outside `JamieProvider`. */
  defaultSession?: string;
  /** Whether the session is a brand-new draft with no turns yet. */
  draft?: boolean;
  /** Override auto-detected transport (`"first-party"` in `strut/jamie`, `"app"` elsewhere). */
  transport?: JamieTransport;
  /** Graph node ref_id linked on a new draft's first turn. */
  about?: string;
  /** Extra host-app context merged into `turnContext(...)` on every turn. */
  context?: Record<string, unknown>;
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
  defaultSession,
  draft: propDraft,
  transport: propTransport,
  about: propAbout,
  context: propContext,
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

  const [localSession, setLocalSession] = useState<string>(() => defaultSession ?? newAppSessionId(sessionPrefix));
  const [localDraft, setLocalDraft] = useState<boolean>(() => defaultSession === undefined);

  const transport: JamieTransport = propTransport ?? provider?.transport ?? defaultJamieTransport(client.app?.name);
  const session = propSession !== undefined ? propSession : provider ? provider.session : localSession;
  const draft =
    propDraft !== undefined
      ? propDraft
      : propSession !== undefined
        ? false
        : provider
          ? provider.draft
          : localDraft;
  const about = propAbout ?? provider?.about;
  const extraContext = provider?.context || propContext ? { ...(provider?.context ?? {}), ...(propContext ?? {}) } : undefined;

  const handleStarted = useCallback(
    (id: string) => {
      if (propSession === undefined) {
        if (provider) provider.markStarted(id);
        else setLocalDraft(false);
      }
      propOnStarted?.(id);
    },
    [propSession, provider, propOnStarted],
  );

  const handleOpen = useCallback(
    (id: string, job?: string) => {
      if (propSession === undefined) {
        if (provider) provider.selectSession(id, { draft: false });
        else {
          setLocalSession(id);
          setLocalDraft(false);
        }
      }
      propOnOpen?.(id, job);
    },
    [propSession, provider, propOnOpen],
  );

  const content = (
    <div
      className={cn("flex h-full min-h-0 w-full flex-col overflow-hidden bg-background text-foreground", className)}
      data-testid="jamie-embed"
    >
      <Thread
        session={session}
        draft={draft}
        transport={transport}
        about={about}
        extraContext={extraContext}
        title={title ?? (transport === "app" ? "Jamie" : undefined)}
        placeholder={placeholder}
        showHeader={showHeader}
        headerActions={headerActions}
        onStarted={handleStarted}
        onOpen={handleOpen}
      />
    </div>
  );

  // When mounted inside `JamieProvider`, TooltipProvider is already mounted.
  return provider ? content : <TooltipProvider delayDuration={200}>{content}</TooltipProvider>;
}
