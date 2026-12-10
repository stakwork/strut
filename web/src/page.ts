// ── Which page the UI shows (plans/member-rights.md) ───────────────────────
// What `App` renders, decided from the address and the session before any
// of it loads: the store front, one thing alone (`?solo=1`), a person's
// apps beside a rail (`?apps=1`, and a MEMBER's page), or the operator's
// shell. Pure, so the root test run covers
// it (no web/node_modules there).
import { soloAccount, soloTheme } from "./app-links";
import { remoteBase } from "./remote-app";

/** The session the page runs under, as `GET /auth/session` says: a host's
 *  ticket names the role; the key login (and the key itself) none. */
export interface PageSession {
  actor?: string;
  role?: "admin" | "member" | "visitor";
}

/** A SERVED box's page (plans/app-repos.md §4.2): the server writes
 *  `<meta name="strut-serve" content="<app>">` into `/` — the app's name,
 *  empty while nothing is deployed yet. `key`: this browser holds the key. */
export interface ServedBox {
  app: string;
  key: boolean;
}

export type Page =
  | { kind: "store" }
  | { kind: "unserved" }
  /** `noAccount`: the host client asked for no account widget (`?account=none`). */
  | { kind: "app"; app: string; input: string | null; visitor: boolean; from?: string; theme?: "light" | "dark"; noAccount?: boolean }
  /** A `from` this host does not open (./remote-app `remoteBase`): why. */
  | { kind: "refused"; message: string }
  | { kind: "artifact"; artifact: string; title?: string }
  /** The apps beside a rail (./components/AppsPage): `app` the one shown
   *  first, none for the assistant; `member` a member's session, which pins
   *  nothing. */
  | { kind: "apps"; app: string | null; input: string | null; member?: boolean; theme?: "light" | "dark"; noAccount?: boolean }
  | { kind: "shell" };

/**
 * The page for this address and session.
 *  - On a SERVED box or custom domain (`served`): its app alone, as a visitor's
 *    page, at any address — `?input=` and `?theme=` as for any app alone — or
 *    another app of this server's public view named by `?app=` (same-origin
 *    hop, e.g. from `strut/tasks` into a task-type app with `&back=`, validated
 *    by `SoloApp` via `GET /public/apps/<app>` so non-public apps are refused;
 *    `?from=` is ignored so remote links never fall back locally). Only
 *    `?shell=1` with the key or a session goes on to the rules below: the
 *    operator's console. Nothing deployed yet: a page that says so.
 *  - `?store=1`: the store front, whoever asks.
 *  - `?app=<name>&from=<base>` (`&public=1`, `&solo=1` implied): another
 *    strut server's public app, alone, with this UI as its host
 *    (./remote-app); a `from` it does not open is a page saying why.
 *  - `?solo=1` beside `?app=` or `?artifact=`: that alone, as before.
 *  - `?apps=1`: the apps here beside a rail, `?app=` the one shown — what
 *    the desktop app opens its window on.
 *  - A MEMBER (a host signed them in as one): an app or a file it names
 *    alone, `?solo=1` or not — a member's session opens nothing else — and
 *    otherwise the apps beside the rail. Never the shell: every route it
 *    reads is an admin's.
 *  - Anyone else: the shell.
 */
export function pickPage(search: string | URLSearchParams, signedIn: PageSession | null, served: ServedBox | null = null): Page {
  const p = typeof search === "string" ? new URLSearchParams(search) : search;
  // A VISITOR's session (plans/app-repos.md §5) opens the public apps and
  // nothing of this page's: as none here.
  const session = signedIn?.role === "visitor" ? null : signedIn;
  const noAccount = soloAccount(p.get("account")) === "none";
  if (served && !(p.get("shell") === "1" && (served.key || session))) {
    if (!served.app) return { kind: "unserved" };
    const theme = soloTheme(p.get("theme"));
    const requested = p.get("from") === null ? p.get("app")?.trim() : "";
    const app = requested || served.app;
    return { kind: "app", app, input: p.get("input"), visitor: true, ...(theme ? { theme } : {}), ...(noAccount ? { noAccount: true } : {}) };
  }
  if (p.get("store") === "1") return { kind: "store" };
  // Another strut server's public app, this UI its host: alone, whoever
  // asks — it reads nothing of this strut's — and never this strut's app
  // of the same name when the server is not one it opens.
  const from = p.get("from");
  const remoteApp = p.get("app");
  if (from !== null && remoteApp) {
    const r = remoteBase(from);
    if ("error" in r) return { kind: "refused", message: `Not opened: ${r.error}.` };
    const theme = soloTheme(p.get("theme"));
    return { kind: "app", app: remoteApp, input: p.get("input"), visitor: true, from: r.base, ...(theme ? { theme } : {}), ...(noAccount ? { noAccount: true } : {}) };
  }
  const member = session?.role === "member";
  const rail = p.get("apps") === "1";
  if (p.get("solo") === "1" || (member && !rail)) {
    const app = p.get("app");
    if (app) {
      const theme = soloTheme(p.get("theme"));
      return { kind: "app", app, input: p.get("input"), visitor: p.get("public") === "1", ...(theme ? { theme } : {}), ...(noAccount ? { noAccount: true } : {}) };
    }
    const artifact = p.get("artifact");
    if (artifact) {
      const title = p.get("title") || undefined;
      return { kind: "artifact", artifact, ...(title ? { title } : {}) };
    }
  }
  if (!rail && !member) return { kind: "shell" };
  const theme = soloTheme(p.get("theme"));
  return {
    kind: "apps",
    app: p.get("app") || null,
    input: p.get("input"),
    ...(member ? { member: true } : {}),
    ...(theme ? { theme } : {}),
    ...(noAccount ? { noAccount: true } : {}),
  };
}

/** strut's own assistant: first on the rail. */
export const ASSISTANT_APP = "strut/jamie";
/** Apps that are no page: a component library other apps import. */
const LIBRARIES = new Set(["strut/views"]);

/** The apps as the rail and its grid show them: no libraries; the
 *  assistant first, then the rest by title — so a pin moves no card. */
export function orderApps<T extends { name: string; title: string }>(apps: T[]): T[] {
  const rank = (a: T) => (a.name === ASSISTANT_APP ? 0 : 1);
  return apps
    .filter((a) => !LIBRARIES.has(a.name))
    .sort((a, b) => rank(a) - rank(b) || a.title.localeCompare(b.title) || a.name.localeCompare(b.name));
}
