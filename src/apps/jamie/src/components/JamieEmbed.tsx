// Jamie inside another app (`import { JamieEmbed } from "strut/jamie"`): the
// same thread as strut/jamie's own page (./Thread), on the app's own chats
// with its viewer, filling its container or folding away. It wears the
// page's colours: the kit's tokens as the app's CSS sets them on `:root`,
// which its popups read too. What only a person decides on strut's own page
// (a proposal, a secret, a merge) opens in Jamie from here.
import { useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUp, History, Maximize2, MessageCircle, PanelLeftClose, Plus, X } from "lucide-react";
import { useHost } from "@strut/kit";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useAppChats } from "../hooks";
import { placeOf, sameChat, type JamieLayout, type JamiePlace, type JamieTrigger } from "../lib/embed";
import { relativeTime } from "../lib/time";
import type { ConversationTurn } from "../lib/types";
import { ViewerContext } from "../viewer";
import { IconButton, PlaceChip } from "./bits";
import { JamieSlotsContext, type JamieSlots } from "./embed-slots";
import { JamieProvider, useJamieState, type JamieChatProps } from "./JamieProvider";
import { Thread } from "./Thread";
import "../styles.css";

export interface JamiePanelProps extends JamieSlots {
  layout?: JamieLayout;
  /** What it folds to (default: a bar on the left, a button on the right). */
  trigger?: JamieTrigger;
  /** The open panel's width, when it folds. */
  width?: number | string;
  className?: string;
  placeholder?: string;
  /** The app's own buttons, in the header. */
  headerActions?: ReactNode;
  place?: JamiePlace | null;
  /** What else Jamie should know about what the person has in front of them,
   *  in plain words: sent with every message, never shown. */
  context?: string;
  /** The graph node (its ref_id) a new chat here is about. */
  about?: string;
  /** A turn ended while this page watched: Jamie may have changed something
   *  the app shows. */
  onTurnSettled?: (turn: ConversationTurn, session: string) => void;
}

/** Which chat and whether it is open (`JamieChatProps`) are the
 *  `JamieProvider`'s when there is one around it. */
export function JamieEmbed({ session, onSessionChange, open, defaultOpen, onOpenChange, ...panel }: JamiePanelProps & JamieChatProps) {
  if (useJamieState()) return <Panel {...panel} />;
  return (
    <JamieProvider
      {...(session !== undefined ? { session } : {})}
      {...(onSessionChange ? { onSessionChange } : {})}
      {...(open !== undefined ? { open } : {})}
      defaultOpen={defaultOpen ?? panel.layout !== "left-sidebar"}
      {...(onOpenChange ? { onOpenChange } : {})}
    >
      <Panel {...panel} />
    </JamieProvider>
  );
}

const SHELL: Record<JamieLayout, string> = {
  full: "h-full w-full",
  "left-sidebar": "jamie-left-sidebar h-full shrink-0 rounded-2xl border",
  "right-drawer": "jamie-right-drawer h-full shrink-0 border-l",
};

function Panel({
  layout = "full",
  trigger = layout === "left-sidebar" ? "bar" : "button",
  width = 400,
  className,
  placeholder,
  headerActions,
  place: at,
  context,
  about,
  onTurnSettled,
  renderCodeBlock,
  renderLink,
  onProposalExpand,
}: JamiePanelProps) {
  const jamie = useJamieState()!;
  const { timeZone } = useHost();
  const folds = layout !== "full";
  const open = !folds || jamie.open;
  const chats = useAppChats(open);
  const [listed, setListed] = useState(false);
  const place = placeOf(at);
  // The page loads with the app's focus where the app put it: the composer
  // takes it once the person opens Jamie or moves to another chat.
  const shown = `${open}:${jamie.session}`;
  const atFirst = useRef(shown);
  const moved = useRef(false);
  if (shown !== atFirst.current) moved.current = true;
  const slots = useMemo<JamieSlots>(
    () => ({ ...(renderCodeBlock ? { renderCodeBlock } : {}), ...(renderLink ? { renderLink } : {}), ...(onProposalExpand ? { onProposalExpand } : {}) }),
    [renderCodeBlock, renderLink, onProposalExpand],
  );
  const rows = chats.data?.conversations ?? [];
  const show = (id: string) => {
    jamie.openChat(id);
    setListed(false);
  };
  const actions = (
    <>
      {headerActions}
      {jamie.switches && rows.length > 0 && (
        <IconButton label={listed ? "Hide chats" : "Show chats"} pressed={listed} onClick={() => setListed((v) => !v)}>
          <History />
        </IconButton>
      )}
      {jamie.switches && (
        <IconButton
          label="New chat"
          onClick={() => {
            jamie.newChat();
            setListed(false);
          }}
        >
          <Plus />
        </IconButton>
      )}
      {folds && (
        <IconButton label="Close" onClick={() => jamie.setOpen(false)}>
          {layout === "left-sidebar" ? <PanelLeftClose /> : <X />}
        </IconButton>
      )}
    </>
  );
  return (
    <ViewerContext.Provider value={chats.data?.viewer}>
      <JamieSlotsContext.Provider value={slots}>
        <TooltipProvider delayDuration={200}>
          {!open && trigger === "bar" && <Bar place={place} placeholder={placeholder} className={className} />}
          {!open && trigger === "button" && (
            <button
              type="button"
              onClick={() => jamie.setOpen(true)}
              data-testid="jamie-open"
              className={cn("inline-flex h-fit w-fit cursor-pointer items-center gap-1.5 rounded-full border bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-muted", className)}
            >
              <MessageCircle className="size-3.5" />
              Ask Jamie
            </button>
          )}
          {/* Folded, the thread stays: it sends what the app asks and tells it
              when a turn ends, and opens where it was left. */}
          <aside
            hidden={!open}
            {...(folds ? { style: { width } } : {})}
            data-testid="jamie-embed"
            data-layout={layout}
            className={cn("min-h-0 flex-col overflow-hidden bg-background text-foreground", open && "flex", SHELL[layout], className)}
          >
            {listed && (
              <div className="max-h-56 shrink-0 overflow-y-auto border-b bg-muted/40 p-2" data-testid="jamie-chats">
                {rows.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => show(c.id)}
                    aria-current={sameChat(c.id, jamie.session) || undefined}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted aria-[current]:bg-accent aria-[current]:font-medium"
                  >
                    <span className="min-w-0 flex-1 truncate">{c.title || "Untitled"}</span>
                    <span className="shrink-0 text-muted-foreground">{relativeTime(c.updatedAt, Date.now(), { ...(timeZone ? { timeZone } : {}) })}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="min-h-0 flex-1">
              <Thread
                session={jamie.session}
                draft={jamie.draft}
                {...(about ? { about } : {})}
                onStarted={jamie.started}
                onOpen={show}
                embed={{
                  actions,
                  place,
                  ...(context ? { context } : {}),
                  ...(placeholder ? { placeholder } : {}),
                  ...(onTurnSettled ? { onTurnSettled } : {}),
                  asked: jamie.asked,
                  take: jamie.take,
                  open,
                  focus: open && moved.current,
                  narrow: folds,
                }}
              />
            </div>
          </aside>
        </TooltipProvider>
      </JamieSlotsContext.Provider>
    </ViewerContext.Provider>
  );
}

/** The folded left sidebar: a message sent from here opens it. */
function Bar({ place, placeholder, className }: { place: ReturnType<typeof placeOf>; placeholder?: string; className?: string }) {
  const jamie = useJamieState()!;
  const [text, setText] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const said = text.trim();
    setText("");
    if (said) jamie.ask(said);
    else jamie.setOpen(true);
  };
  return (
    <form
      onSubmit={submit}
      data-testid="jamie-bar"
      className={cn("jamie-bar pointer-events-auto flex h-fit w-full max-w-xl items-center gap-2 rounded-2xl border bg-background px-3 py-2 text-foreground", className)}
    >
      {place && <PlaceChip place={place} className="hidden max-w-44 shrink-0 sm:inline-flex" />}
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder ?? "Ask Jamie…"}
        aria-label="Message Jamie"
        className="h-8 min-w-0 flex-1 bg-transparent px-1 text-sm placeholder:text-muted-foreground focus:outline-none"
      />
      {text.trim() ? (
        <button type="submit" aria-label="Send" className="inline-flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-primary text-primary-foreground hover:opacity-90">
          <ArrowUp className="size-4" />
        </button>
      ) : (
        <IconButton label="Open chat" onClick={() => jamie.setOpen(true)}>
          <Maximize2 />
        </IconButton>
      )}
    </form>
  );
}
