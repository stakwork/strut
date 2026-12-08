import { useEffect, useState } from "preact/hooks";
import * as api from "../api";
import { appKey } from "../app-links";
import { replaceUrl, reportReady } from "../embed";
import { errorMessage } from "../helpers";
import { CloseIcon, GridIcon, PinIcon } from "../icons";
import { ASSISTANT_APP, orderApps } from "../page";
import { appInitials, hueOf } from "./AppRail";
import { SoloApp } from "./SoloApp";
import { useHostWords } from "../use-host-words";
import { Who } from "./Who";

// ── The apps beside a rail (`?apps=1`, and a member's page) ────────────────
//
// What the desktop app opens its window on, and what a MEMBER who opens
// strut directly gets: the apps here as a person uses them, with none of
// the operator's shell. A thin rail on the left: the assistant (strut/jamie)
// first, then the apps pinned as tabs (`pinned`, the same flag every host
// reads; pinning holds an app at the version it shows), then any other app
// opened here, which a ✕ takes off; All apps at the foot, a grid that opens
// and (for anyone but a member) pins and unpins each. The app picked fills
// the rest, as it does alone (./SoloApp, its side panel included).
//
// An app stays loaded once opened, hidden while another shows, so coming
// back to it is instant and a reply the assistant is streaming goes on. A
// new one fades in once its page has started (SoloApp's `onReady`, what
// `strut:ready` tells a host that frames it), over "Loading the app…", so
// its frame's blank document never flashes. A
// link in an app that asks for another app as the page (`open=page`) picks
// that app here instead of loading it over the window — a native window
// has no Back to come home with. The address follows what is on screen
// (`?apps=1&app=<key>&input=<its input>`), so a reload, or the link, opens
// it again. No app named: the assistant, else the first pinned app, else
// All apps.

/** An app opened beside the rail, and what it was last opened with. */
interface Opened {
  app: string;
  input: string | null;
}

export function AppsPage(props: {
  app: string | null;
  input: string | null;
  /** A member's session: no pinning, and who is signed in on All apps. */
  member?: boolean;
  actor?: string;
  theme?: "light" | "dark";
  noAccount?: boolean;
}) {
  const [apps, setApps] = useState<api.AppListEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState<Opened[]>(() => (props.app ? [{ app: props.app, input: props.input }] : []));
  /** The app on screen by key; null: All apps; undefined: not picked yet. */
  const [selected, setSelected] = useState<string | null | undefined>(props.app ?? undefined);
  const [tip, setTip] = useState<{ text: string; top: number } | null>(null);
  /** The apps whose page has started: shown; the rest wait, hidden. */
  const [started, setStarted] = useState<ReadonlySet<string>>(() => new Set());
  const words = useHostWords();

  const load = () =>
    api.listApps().then(
      (listed) => {
        setApps(orderApps(listed));
        setError(null);
        return listed;
      },
      (err: unknown) => {
        setError(errorMessage(err));
        return null;
      },
    );

  /** Shows `app`, opening it if it is not yet. `input`: what to open it
   *  with; undefined keeps what it shows. */
  const show = (app: string, input?: string | null) => {
    setOpened((o) => {
      const at = o.findIndex((x) => x.app === app);
      if (at < 0) return [...o, { app, input: input ?? null }];
      if (input === undefined || o[at]!.input === input) return o;
      return o.map((x, i) => (i === at ? { app, input } : x));
    });
    setSelected(app);
    setTip(null);
  };

  useEffect(() => {
    // The window takes the apps' look from its first paint (index.html, for
    // `?apps=1`); a member's page, picked by the session, from here.
    const html = document.documentElement;
    if (!html.classList.contains("solo") && !html.classList.contains("solo-light")) html.classList.add(props.theme === "light" ? "solo-light" : "solo");
    void load().then((listed) => {
      if (props.app) return;
      const first = listed ? orderApps(listed).find((a) => a.name === ASSISTANT_APP || a.pinned) : undefined;
      if (first) show(appKey(first));
      else setSelected(null);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const shownInput = selected ? (opened.find((o) => o.app === selected)?.input ?? null) : null;
  useEffect(() => {
    if (selected === undefined) return;
    const url = new URL(location.href);
    url.searchParams.set("apps", "1");
    if (selected) url.searchParams.set("app", selected);
    else url.searchParams.delete("app");
    if (shownInput) url.searchParams.set("input", shownInput);
    else url.searchParams.delete("input");
    replaceUrl(`${url.pathname}${url.search}${url.hash}`);
    if (selected === null) reportReady();
  }, [selected, shownInput]);

  const listed = apps ?? [];
  const assistant = listed.find((a) => a.name === ASSISTANT_APP);
  const pinned = listed.filter((a) => a.pinned && a !== assistant);
  const onRail = new Set([...(assistant ? [assistant] : []), ...pinned].map(appKey));
  const others = opened.filter((o) => !onRail.has(o.app));
  const titleOf = (key: string) => listed.find((a) => appKey(a) === key)?.title || key;

  /** An app asked for as the page, from a link in one: picked here. One
   *  the list has not seen yet (just built) has it read again. */
  const openPage = (to: { app: string; input?: string }) => {
    if (!listed.some((a) => appKey(a) === to.app)) void load();
    show(to.app, to.input);
  };
  const setInput = (app: string, input: string | null) => setOpened((o) => o.map((x) => (x.app === app ? { app, input } : x)));
  const markStarted = (app: string) => setStarted((s) => (s.has(app) ? s : new Set(s).add(app)));
  const close = (app: string) => {
    setOpened((o) => o.filter((x) => x.app !== app));
    setStarted((s) => {
      const next = new Set(s);
      next.delete(app);
      return next;
    });
    if (selected !== app) return;
    if (assistant) show(appKey(assistant));
    else setSelected(null);
  };
  const showAll = () => {
    setSelected(null);
    setTip(null);
    void load();
  };
  const tipFor = (e: Event, text: string) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setTip({ text, top: r.top + r.height / 2 });
  };
  const tile = (key: string, title: string, closable = false) => (
    <span key={key} class="apps-page-slot">
      <button
        type="button"
        class={`app-rail-tile${selected === key ? " is-active" : ""}`}
        style={{ "--hue": hueOf(key) }}
        aria-label={title}
        aria-current={selected === key ? "page" : undefined}
        onMouseEnter={(e) => tipFor(e, title)}
        onMouseLeave={() => setTip(null)}
        onFocus={(e) => tipFor(e, title)}
        onBlur={() => setTip(null)}
        onClick={() => show(key)}
      >
        {appInitials(title)}
      </button>
      {closable && (
        <button type="button" class="apps-page-close" aria-label={`Close ${title}`} title="Close" onClick={() => close(key)}>
          <CloseIcon size={9} />
        </button>
      )}
    </span>
  );

  return (
    <div class="app-solo apps-page">
      <nav class="apps-page-rail" aria-label="Apps" onScroll={() => setTip(null)}>
        {assistant && tile(appKey(assistant), assistant.title)}
        {assistant && (pinned.length > 0 || others.length > 0) && <span class="apps-page-sep" />}
        {pinned.map((a) => tile(appKey(a), a.title))}
        {others.map((o) => tile(o.app, titleOf(o.app), true))}
        <span class="apps-page-spacer" />
        <button
          type="button"
          class={`apps-page-all${selected === null ? " is-active" : ""}`}
          aria-label="All apps"
          aria-current={selected === null ? "page" : undefined}
          onMouseEnter={(e) => tipFor(e, "All apps")}
          onMouseLeave={() => setTip(null)}
          onFocus={(e) => tipFor(e, "All apps")}
          onBlur={() => setTip(null)}
          onClick={showAll}
        >
          <GridIcon size={18} />
        </button>
      </nav>
      <div class="apps-page-main">
        {selected && !started.has(selected) && <div class="empty">{words.loadingApp}</div>}
        {opened.map((o) => (
          <div key={o.app} class={`apps-page-app${started.has(o.app) ? "" : " is-loading"}`} hidden={o.app !== selected}>
            <SoloApp
              app={o.app}
              input={o.input}
              {...(props.theme ? { theme: props.theme } : {})}
              {...(props.noAccount ? { noAccount: true } : {})}
              onOpen={openPage}
              onInput={(input) => setInput(o.app, input)}
              onReady={() => markStarted(o.app)}
            />
          </div>
        ))}
        {selected === null && (
          <AllApps
            apps={apps}
            error={error}
            canPin={!props.member}
            {...(props.actor ? { actor: props.actor } : {})}
            onOpen={(key) => show(key)}
            onPinned={() => void load()}
          />
        )}
        {selected === undefined && opened.length === 0 && <div class="empty">Loading apps…</div>}
      </div>
      {tip && <div class="app-rail-tip" role="tooltip" style={{ top: `${tip.top}px` }}>{tip.text}</div>}
    </div>
  );
}

/** Every app here as a grid: a click opens one; the pin puts it on the
 *  rail, or takes it off. The assistant is always on the rail. */
function AllApps(props: {
  apps: api.AppListEntry[] | null;
  error: string | null;
  canPin: boolean;
  actor?: string;
  onOpen: (key: string) => void;
  onPinned: () => void;
}) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const needle = q.trim().toLowerCase();
  const shown = (props.apps ?? []).filter((a) => !needle || `${a.title} ${a.name} ${a.description ?? ""}`.toLowerCase().includes(needle));
  const pin = (a: api.AppListEntry) => {
    setBusy(a.name);
    setPinError(null);
    api
      .setAppPinned(a.name, !a.pinned)
      .then(props.onPinned, (err: unknown) => setPinError(errorMessage(err)))
      .finally(() => setBusy(null));
  };
  return (
    <div class="apps-page-grid">
      <header class="apps-page-head">
        <h1>Apps</h1>
        {props.actor && (
          <span class="apps-page-who">
            Signed in as <Who actor={props.actor} />
          </span>
        )}
        <input
          type="search"
          class="apps-page-search"
          placeholder="Search"
          aria-label="Search apps"
          value={q}
          onInput={(e) => setQ(e.currentTarget.value)}
        />
      </header>
      {pinError && <div class="apps-page-error">{pinError}</div>}
      {props.apps === null ? (
        <div class="empty">{props.error ? `Could not list the apps: ${props.error}` : "Loading apps…"}</div>
      ) : props.apps.length === 0 ? (
        <div class="empty">No apps here yet.</div>
      ) : shown.length === 0 ? (
        <div class="empty">No app matches “{q.trim()}”.</div>
      ) : (
        <ul class="apps-page-cards">
          {shown.map((a) => {
            const key = appKey(a);
            const title = a.title || a.name;
            return (
              <li key={key} class="apps-page-card">
                <button type="button" class="apps-page-open" onClick={() => props.onOpen(key)}>
                  <span class="app-rail-tile" style={{ "--hue": hueOf(key) }} aria-hidden="true">
                    {appInitials(title)}
                  </span>
                  <span class="apps-page-title">{title}</span>
                  {a.description && <span class="apps-page-desc">{a.description}</span>}
                </button>
                {props.canPin && a.name !== ASSISTANT_APP && (
                  <button
                    type="button"
                    class={`apps-page-pin${a.pinned ? " is-on" : ""}`}
                    aria-pressed={!!a.pinned}
                    aria-label={a.pinned ? `Unpin ${title}` : `Pin ${title}`}
                    title={a.pinned ? "Unpin" : "Pin"}
                    disabled={busy === a.name}
                    onClick={() => pin(a)}
                  >
                    <PinIcon />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
