/** THE WORKER GATE (bootstrap.ts wraps every app in it). A page whose
 *  app.yaml names a `worker:` package is a worker's page: once its viewer is
 *  signed in, the kit asks the package who they are (`<package>/me`, as
 *  `useWorker()` does). When they may take none of the page's work and hold
 *  nothing of it, or they are suspended or banned, the page shows a standard
 *  screen in place of the app, so a worker never meets the page's own
 *  controls only to be refused by them.
 *
 *  - The page's work is the `types` that name this page as their `app` (a
 *    server that lists only this page's leaves `app` empty or this page's);
 *    anything in hand (`holding`, work saved as it goes, an answer waiting
 *    on its check, one sent back) keeps the page open.
 *  - Until the viewer is signed in (a visitor in the public view), the app
 *    shows: its own front screen and sign-in. If the package cannot say,
 *    the app shows too: the gate never blocks on its own failure.
 *  - An invite the page was opened with goes with the call, so a worker
 *    arriving by one is given the work before the gate looks.
 *  - A page that shows its own screen for a viewer with no work here calls
 *    `useOwnAccessScreen()` (strut/views' WorkerPage does), and the gate
 *    stands down for it. */
import { createContext, createElement, useCallback, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { workerPackage } from "./client.js";
import { useApp, useHost, useWords, useWorker, type WorkerInfo } from "./hooks.js";
import { useVisitor } from "./visitor-hooks.js";

/** The gate's: a page that draws its own screen calls it to stand the gate down. */
const GateContext = createContext<(() => void) | undefined>(undefined);

/** A worker page that shows its own screen for a viewer with no work here
 *  calls this, and the kit's gate stands down for it. */
export function useOwnAccessScreen(): void {
  const standDown = useContext(GateContext);
  useLayoutEffect(() => standDown?.(), [standDown]);
}

/** Why the viewer may do nothing on `page`: `blocked` (suspended or banned),
 *  `none` (no work of the page is theirs to take, and nothing of it is in
 *  hand), or undefined when the page is theirs to use. */
export function noWorkHere(me: WorkerInfo, page: string | undefined): "blocked" | "none" | undefined {
  if (me.status === "suspended" || me.status === "banned") return "blocked";
  const held = me as WorkerInfo & { keeping?: unknown[]; judging?: unknown[]; sentBack?: unknown[] };
  if (me.holding || held.keeping?.length || held.judging?.length || held.sentBack?.length) return undefined;
  return (me.types ?? []).some((t) => !t.app || !page || t.app === page) ? undefined : "none";
}

const WORDS = {
  en: { none: "Not open to you yet", noneText: "This work isn't open to you. Ask for an invite to it.", blocked: "No work for you here", blockedText: "Your account can't take work here.", again: "Check again" },
  es: { none: "Aún no está abierto para ti", noneText: "Este trabajo no está abierto para ti. Pide una invitación.", blocked: "No hay trabajo para ti aquí", blockedText: "Tu cuenta no puede tomar trabajo aquí.", again: "Volver a comprobar" },
  de: { none: "Noch nicht für dich offen", noneText: "Diese Arbeit ist für dich nicht offen. Bitte um eine Einladung.", blocked: "Hier gibt es keine Arbeit für dich", blockedText: "Dein Konto kann hier keine Arbeit übernehmen.", again: "Erneut prüfen" },
  "zh-Hans": { none: "暂未向你开放", noneText: "这项工作尚未向你开放。请索取邀请。", blocked: "这里没有你的工作", blockedText: "你的账户无法在这里接收工作。", again: "再次检查" },
  "zh-Hant": { none: "尚未向你開放", noneText: "這項工作尚未向你開放。請索取邀請。", blocked: "這裡沒有你的工作", blockedText: "你的帳戶無法在這裡接收工作。", again: "再次檢查" },
};

/** The screen in the page's place: why, and a way to look again. */
function NoWork(props: { why: "blocked" | "none"; again: () => void; checking: boolean }) {
  const w = useWords(WORDS);
  const blocked = props.why === "blocked";
  return createElement(
    "main",
    { role: "status", className: "strut-no-work flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-8 text-center text-foreground" },
    createElement("h1", { className: "text-xl font-semibold" }, blocked ? w.blocked : w.none),
    createElement("p", { className: "max-w-sm text-sm text-muted-foreground" }, blocked ? w.blockedText : w.noneText),
    blocked
      ? null
      : createElement(
          "button",
          { type: "button", onClick: props.again, disabled: props.checking, className: "mt-2 rounded-md border px-4 py-2 text-sm font-medium disabled:opacity-50" },
          w.again,
        ),
  );
}

/** Wraps the app (bootstrap.ts): the app, or in a worker's page whose
 *  signed-in viewer may do nothing there, the screen that says so. */
export function WorkerGate(props: { children?: ReactNode }) {
  const [ownScreen, setOwnScreen] = useState(false);
  const standDown = useCallback(() => setOwnScreen(true), []);
  const worker = !!workerPackage();
  const host = useHost();
  const visitor = useVisitor();
  const page = useApp()?.name;
  // A member's or an admin's page is signed in already; a visitor signs in on the page.
  const signedIn = !host.public || !!visitor.actor;
  const looking = worker && signedIn && !ownScreen;
  const me = useWorker({ enabled: looking });
  const why = looking && me.data ? noWorkHere(me.data, page) : undefined;
  return createElement(
    GateContext.Provider,
    { value: standDown },
    why ? createElement(NoWork, { why, again: () => void me.refetch(), checking: me.isFetching }) : props.children,
  );
}
