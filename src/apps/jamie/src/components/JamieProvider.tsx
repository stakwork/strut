// Which chat an app's Jamie shows, whether it is open, and the messages the
// app sends itself (`useJamie().ask`): shared by the panel (./JamieEmbed) and
// the app's own buttons.
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { newAppSessionId } from "../lib/chat";
import type { JamieAsk } from "../lib/embed";

export interface JamieChatProps {
  /** The chat shown, by an id of the app's own ("card-12"): strut keeps it to
   *  this app and its viewer. Left out, Jamie starts on a new chat. */
  session?: string;
  /** The person started or picked another chat. With `session` set, the app
   *  answers by changing it; without this, they stay on the one it named. */
  onSessionChange?: (session: string) => void;
  /** Whether the panel is open, when the app keeps that itself. */
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export interface JamieAskOptions extends Partial<Omit<JamieAsk, "id" | "prompt">> {
  /** In a new chat (default: the one shown, or `session`). An app that names
   *  the chat itself with no `onSessionChange` has that one alone. */
  fresh?: boolean;
  /** Open the panel too (default true). */
  open?: boolean;
}

export interface JamieChat {
  session: string;
  /** Nothing was said in it yet. */
  draft: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  /** Show another chat. */
  openChat: (session: string) => void;
  /** Show a new one; its id. */
  newChat: () => string;
  /** Send a message as the person; the chat it goes to. */
  ask: (prompt: string, options?: JamieAskOptions) => string;
}

/** The panel's side of it: never the app's. */
interface JamieState extends JamieChat {
  /** The person may move between chats. */
  switches: boolean;
  started: (session: string) => void;
  /** Messages the app sent that no thread has yet, oldest first. */
  asked: readonly JamieAsk[];
  /** True once per message, for the one thread that sends it. */
  take: (ask: JamieAsk) => boolean;
}

const JamieContext = createContext<JamieState | null>(null);

export function JamieProvider({ children, session: named, onSessionChange, open: held, defaultOpen = false, onOpenChange }: JamieChatProps & { children: ReactNode }) {
  const [own, setOwn] = useState(() => newAppSessionId());
  /** The new chat no one has written in yet. */
  const [fresh, setFresh] = useState<string | null>(own);
  const [ownOpen, setOwnOpen] = useState(defaultOpen);
  const [asked, setAsked] = useState<readonly JamieAsk[]>([]);
  const asks = useRef(0);
  const taken = useRef(new Set<number>());
  const session = named ?? own;
  const open = held ?? ownOpen;
  const switches = named === undefined || !!onSessionChange;

  const setOpen = useCallback(
    (next: boolean) => {
      setOwnOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const openChat = useCallback(
    (id: string) => {
      setOwn(id);
      onSessionChange?.(id);
    },
    [onSessionChange],
  );
  const newChat = useCallback(() => {
    const id = newAppSessionId();
    setFresh(id);
    openChat(id);
    return id;
  }, [openChat]);
  const ask = useCallback(
    (prompt: string, { fresh: anew, open: show = true, session: to, ...rest }: JamieAskOptions = {}) => {
      const target = !switches ? session : (to ?? (anew ? newChat() : session));
      if (to && target !== session) openChat(target);
      if (show) setOpen(true);
      const id = ++asks.current;
      setAsked((q) => [...q, { id, session: target, prompt, ...rest }]);
      return target;
    },
    [session, switches, newChat, openChat, setOpen],
  );
  const started = useCallback((id: string) => setFresh((cur) => (cur === id ? null : cur)), []);
  const take = useCallback((a: JamieAsk) => {
    if (taken.current.has(a.id)) return false;
    taken.current.add(a.id);
    setAsked((q) => q.filter((x) => x.id !== a.id));
    return true;
  }, []);

  const value = useMemo<JamieState>(
    () => ({ session, draft: fresh === session, open, setOpen, openChat, newChat, ask, switches, started, asked, take }),
    [session, fresh, open, setOpen, openChat, newChat, ask, switches, started, asked, take],
  );
  return <JamieContext.Provider value={value}>{children}</JamieContext.Provider>;
}

export const useJamieState = () => useContext(JamieContext);

/** The app's own controls of its Jamie: open it, move between chats, send a
 *  message. Inside a `JamieProvider`. */
export function useJamie(): JamieChat {
  const state = useContext(JamieContext);
  if (!state) throw new Error("useJamie() needs a <JamieProvider> around it");
  return state;
}
