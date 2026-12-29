import { useEffect, useRef, useState } from "preact/hooks";
import * as api from "../api";
import { appToolInput, frameableHold, frameableWebUrl, holdAddress, holdNavigation, namesApp, pageOpen, panelAppTabAddress, panelOpens, panelTarget, webNavigation, type PanelTarget } from "../app-links";
import { STATE_LABEL, appVersionRows, isHeld, isSeeded, liveRelease, modeChange, panelChip, panelKey, rowChange, when, type LiveChange } from "../app-versions";
import { errorMessage } from "../helpers";
import { ArrowLeftIcon, ArrowRightIcon, CloseIcon, ExternalIcon, ReloadIcon } from "../icons";
import { useListedApp } from "../use-listed-app";
import { AppHost, type HostedApp } from "./AppHost";
import { ArtifactViewer } from "./ArtifactViewer";
import { ShareLinkButton } from "./CopyButton";
import { WidthResizer } from "./FlyoutResizer";

// ── An app's page with a side panel beside it (plans/jamie-app.md §4) ──────
//
// What an app cannot show in its own document — its CSP frames nothing
// (`frame-src 'none'`) and `run/files` stops at 2 MB — it hands to its host
// as a strut deep link through `ui/open-link`: `?artifact=<served path>` (a
// job's file, a run's artifact, a peer's through the read-through) or
// `?app=<key>` (another app, a peer's too). This host opens those in a
// PANEL beside the app (`panelTarget`, ../app-links) instead of navigating
// away, so the app stays on screen with its state: the file through the
// artifact viewer — which runs a page an agent wrote under its file token
// (`?t=`, never the key while the strut has a secret to sign one) and shows
// a peer's file from its bytes, with no credential in its URL — and the
// app through the app host, in a frame of its own. A new link replaces what
// the panel shows (an app's new input goes to it in place); ✕ closes it; its
// left edge resizes it (`--app-panel-width` on the split, kept in
// localStorage); in a narrow container it lies over the app. A third thing
// it opens is what a job holds at an address (`?job=<id>&hold=<kind>`, a
// pod's app): the panel reads the address from the job (`GET
// /jobs/:id/urls`), never from the link, and frames it under a browser's
// bar that never shows the address's token and loads nothing in the frame
// off the address's own origin. A fourth is a web page (`?url=https://…`),
// only just after the person's click (`panelOpens`): the app wrote the
// address, and loading it sends the address to its site.
// Everything else — a link to the app on screen, an app asked for as the
// page (`open=page`), a workflow, a run, a job — goes to the
// caller's `onNavigate` as before. The panel's own app links the same way:
// a file or a third app replaces it, a link to the page beside it is that
// page's. Used by the canvas area's host (../app.tsx) and the page alone
// (./SoloApp), which is how Hive and Peel frame an app: the panel is inside
// that one page. A visitor's page (the public view) has no panel: what it
// would open is read with the viewer's credential.

type AppHostProps = Parameters<typeof AppHost>[0];

/** The panel's narrowest, and the least it leaves the app beside it. */
const PANEL_MIN = 320;
const MAIN_MIN = 360;

export function AppWithPanel(props: AppHostProps) {
  const [panel, setPanel] = useState<PanelTarget | null>(null);
  const splitRef = useRef<HTMLDivElement>(null);
  if (props.visitor) return <AppHost {...props} />;
  const outer = props.onNavigate;
  /** What an app's link asks for, the panel's own app's too. A web page nobody clicked for is dropped. */
  const open = (target: PanelTarget) => {
    if (panelOpens(target, navigator.userActivation)) setPanel(target);
  };
  const onNavigate = (params: Record<string, string>) => {
    const target = panelTarget(params, [props.app]);
    if (target) {
      open(target);
      return true;
    }
    return outer ? outer(params) : false;
  };
  return (
    <div class={`app-split${panel ? " has-panel" : ""}`} ref={splitRef}>
      <div class="app-split-main">
        <AppHost {...props} onNavigate={onNavigate} />
      </div>
      {panel && (
        <aside class="app-panel" aria-label="Beside the app">
          <WidthResizer
            holder={() => splitRef.current}
            panel=".app-panel"
            property="--app-panel-width"
            storageKey="strut.appPanelWidth"
            defaultWidth={520}
            minWidth={PANEL_MIN}
            maxWidth={() => (splitRef.current?.clientWidth ?? window.innerWidth) - MAIN_MIN}
          />
          {"artifact" in panel
            ? <ArtifactViewer path={panel.artifact} {...(panel.title ? { title: panel.title } : {})} {...(panel.gallery ? { gallery: panel.gallery } : {})} {...(panel.conversation ? { conversationId: panel.conversation } : {})} solo onClose={() => setPanel(null)} />
            : "hold" in panel
            ? <PanelHold key={`${panel.job}/${panel.hold}`} job={panel.job} hold={panel.hold} onClose={() => setPanel(null)} />
            : "url" in panel
            ? <PanelWeb key={panel.url} url={panel.url} onClose={() => setPanel(null)} />
            : <PanelApp
                target={panel}
                beside={props.app}
                theme={props.theme}
                onTarget={open}
                onNavigate={outer}
                onClose={() => setPanel(null)}
              />}
        </aside>
      )}
    </div>
  );
}

/** The frame's sandbox: the page's own scripts, forms, storage and popups
 *  (a sign-in that opens a window), and no navigating this page away. */
const HOLD_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-storage-access-by-user-activation";

/** What a job holds at an address, in the panel: read from the job, then
 *  framed in a small browser (`HoldBrowser`). The address is on another
 *  site (a pod's), so a sign-in that needs its cookies may not hold in the
 *  frame — the tab always works. */
function PanelHold(props: { job: string; hold: string; onClose: () => void }) {
  /** Undefined while the job is read; null when it holds no such address. */
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  /** The job's other addresses (a pod's other frontend), which the bar loads in the frame too. */
  const [also, setAlso] = useState<string[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let on = true;
    api.getJobUrls(props.job).then(
      (r) => {
        if (!on) return;
        setUrl(frameableHold(r.urls[props.hold], location.origin));
        setAlso(Object.values(r.urls).flatMap((u) => frameableHold(u, location.origin) ?? []));
      },
      (err) => on && setError(errorMessage(err)),
    );
    return () => {
      on = false;
    };
  }, [props.job, props.hold]);
  const title = props.hold.charAt(0).toUpperCase() + props.hold.slice(1);
  if (url) return <HoldBrowser key={url} url={url} also={also} title={title} onClose={props.onClose} />;
  return (
    <div class="app-panel-app">
      <div class="app-panel-head">
        <span class="app-panel-title">{title}</span>
        <span class="app-panel-sub">{props.job}</span>
        <button class="copy-btn" onClick={props.onClose} aria-label="Close" title="Close"><CloseIcon /></button>
      </div>
      <div class="app-panel-body">
        <div class="empty">{error || (url === null ? `This job holds no ${props.hold} with an address now.` : "Reading the job…")}</div>
      </div>
    </div>
  );
}

/** The hold framed under a browser's bar: Back and Forward over the
 *  addresses entered here (the frame is another site's, so it never says
 *  where its own links led), Reload, which spins until the page loads, the
 *  address, Open in a tab and ✕. The bar never shows the hold's own address
 *  past its origin (`holdAddress`: a pod's is a sign-in link with its
 *  token), and only an address on the origin of the hold or of another of
 *  the job's addresses (a pod's other frontend) loads in the frame
 *  (`holdNavigation`): one anywhere else opens in a tab. */
function HoldBrowser(props: { url: string; also: string[]; title: string; onClose: () => void }) {
  const [entries, setEntries] = useState<string[]>([props.url]);
  const [index, setIndex] = useState(0);
  const [reloads, setReloads] = useState(0);
  const [loading, setLoading] = useState(true);
  const current = entries[index] ?? props.url;
  const [address, setAddress] = useState(() => holdAddress(props.url));

  /** Loads `list[at]` in the frame, and shows it in the bar. */
  const show = (list: string[], at: number) => {
    setEntries(list);
    setIndex(at);
    setAddress(holdAddress(props.url, list[at]));
    setLoading(true);
  };
  const visit = (input: string) => {
    const to = holdNavigation(input, props.url, props.also);
    if (!to) return;
    if ("tab" in to) {
      window.open(to.tab, "_blank", "noopener,noreferrer");
      setAddress(holdAddress(props.url, current));
      return;
    }
    show([...entries.slice(0, index + 1), to.frame], index + 1);
  };

  return (
    <div class="app-panel-app">
      <div class="app-panel-head hold-bar">
        <button class="copy-btn" onClick={() => show(entries, index - 1)} disabled={index === 0} aria-label="Back" title="Back"><ArrowLeftIcon size={13} /></button>
        <button class="copy-btn" onClick={() => show(entries, index + 1)} disabled={index >= entries.length - 1} aria-label="Forward" title="Forward"><ArrowRightIcon size={13} /></button>
        <button
          class={`copy-btn hold-reload${loading ? " is-loading" : ""}`}
          onClick={() => {
            setReloads((n) => n + 1);
            setLoading(true);
          }}
          aria-label="Reload"
          title="Reload"
        >
          <ReloadIcon />
        </button>
        <form
          class="hold-address"
          onSubmit={(e) => {
            e.preventDefault();
            visit(address);
          }}
        >
          <input
            class="hold-address-input"
            value={address}
            onInput={(e) => setAddress(e.currentTarget.value)}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Address"
            spellcheck={false}
            autocomplete="off"
            autocapitalize="off"
          />
        </form>
        <a class="copy-btn" href={props.url} target="_blank" rel="noopener noreferrer" aria-label="Open in a tab" title="Open in a tab"><ExternalIcon size={12} /></a>
        <button class="copy-btn" onClick={props.onClose} aria-label="Close" title="Close"><CloseIcon /></button>
      </div>
      <div class="app-panel-body">
        <iframe
          key={`${index}:${reloads}`}
          class="app-panel-frame"
          src={current}
          title={props.title}
          sandbox={HOLD_SANDBOX}
          referrerpolicy="no-referrer"
          allow="clipboard-read; clipboard-write; fullscreen"
          onLoad={() => setLoading(false)}
        />
      </div>
    </div>
  );
}

/** An external web URL in the side panel (`?url=https://…`): Back, Forward,
 *  Reload, editable address bar, Open in new tab (next to Close), and ✕.
 *  Checks `/link-preview` first: when the site allows framing, loads it in a
 *  sandboxed iframe; when it sends `X-Frame-Options` / `frame-ancestors`
 *  refusing embedding (such as GitHub), shows a clean preview card with
 *  favicon, title, description, and an Open in new tab button instead of a
 *  broken browser error frame. */
function PanelWeb(props: { url: string; onClose: () => void }) {
  const [entries, setEntries] = useState<string[]>([props.url]);
  const [index, setIndex] = useState(0);
  const [reloads, setReloads] = useState(0);
  const [loading, setLoading] = useState(true);
  const current = entries[index] ?? props.url;
  const [address, setAddress] = useState(props.url);
  const [preview, setPreview] = useState<api.LinkPreviewResponse | null | undefined>(undefined);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let on = true;
    setPreview(undefined);
    setLoading(true);
    setCopied(false);
    const safe = frameableWebUrl(current, location.origin);
    if (!safe) {
      setPreview(null);
      setLoading(false);
      return;
    }
    api.getLinkPreview(safe).then(
      (r) => {
        if (!on) return;
        setPreview(r);
        if (!r.frameable) setLoading(false);
      },
      () => {
        if (!on) return;
        setPreview(null);
        setLoading(false);
      },
    );
    return () => {
      on = false;
    };
  }, [current, reloads]);

  const show = (list: string[], at: number) => {
    const next = list[at] ?? props.url;
    setEntries(list);
    setIndex(at);
    setAddress(next);
  };

  const visit = (input: string) => {
    const to = webNavigation(input);
    if (!to) {
      setAddress(current);
      return;
    }
    show([...entries.slice(0, index + 1), to], index + 1);
  };

  const host = (() => {
    try {
      return new URL(current).hostname;
    } catch {
      return current;
    }
  })();

  const copyCurrent = () => {
    void navigator.clipboard?.writeText(current).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => undefined);
  };

  const canFrame = !!preview?.frameable && !!frameableWebUrl(current, location.origin);

  return (
    <div class="app-panel-app">
      <div class="app-panel-head hold-bar">
        <button class="copy-btn" onClick={() => show(entries, index - 1)} disabled={index === 0} aria-label="Back" title="Back"><ArrowLeftIcon size={13} /></button>
        <button class="copy-btn" onClick={() => show(entries, index + 1)} disabled={index >= entries.length - 1} aria-label="Forward" title="Forward"><ArrowRightIcon size={13} /></button>
        <button
          class={`copy-btn hold-reload${loading ? " is-loading" : ""}`}
          onClick={() => {
            setReloads((n) => n + 1);
            setLoading(true);
          }}
          aria-label="Reload"
          title="Reload"
        >
          <ReloadIcon />
        </button>
        <form
          class="hold-address"
          onSubmit={(e) => {
            e.preventDefault();
            visit(address);
          }}
        >
          <input
            class="hold-address-input"
            value={address}
            onInput={(e) => setAddress(e.currentTarget.value)}
            onFocus={(e) => e.currentTarget.select()}
            aria-label="Address"
            spellcheck={false}
            autocomplete="off"
            autocapitalize="off"
          />
        </form>
        <a
          class="copy-btn"
          href={current}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open in new tab"
          title="Open in new tab"
        >
          <ExternalIcon size={12} />
        </a>
        <button class="copy-btn" onClick={props.onClose} aria-label="Close" title="Close"><CloseIcon /></button>
      </div>
      <div class="app-panel-body">
        {preview === undefined ? (
          <div class="empty">Loading {host}…</div>
        ) : canFrame ? (
          <iframe
            key={`${index}:${reloads}`}
            class="app-panel-frame"
            src={current}
            title={preview.title || host}
            sandbox={HOLD_SANDBOX}
            referrerpolicy="no-referrer"
            allow="clipboard-write; fullscreen"
            onLoad={() => setLoading(false)}
          />
        ) : (
          <div class="web-panel-fallback">
            <div class="web-panel-card">
              <div class="web-panel-host-row">
                {preview?.favicon && preview.favicon.startsWith("data:image/") && (
                  <img class="web-panel-favicon" src={preview.favicon} alt="" />
                )}
                <span class="web-panel-host">{preview?.host || host}</span>
              </div>
              {preview?.title && <div class="web-panel-title">{preview.title}</div>}
              {preview?.description && <p class="web-panel-desc">{preview.description}</p>}
              <div class="web-panel-url" title={current}>{current}</div>
              <p class="web-panel-note">{preview?.host || host} doesn’t allow embedding in a side panel.</p>
              <div class="web-panel-actions">
                <a
                  class="btn btn-sm btn-primary"
                  href={current}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  Open in new tab
                </a>
                <button type="button" class="btn btn-sm" onClick={copyCurrent}>
                  {copied ? "Copied" : "Copy link"}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Another app in the panel: looked up by its key (the version to show),
 *  under a bar with its title and ✕. */
function PanelApp(props: {
  target: { app: string; input?: string };
  /** The page the panel is beside. */
  beside: HostedApp;
  theme?: "light" | "dark";
  /** What the panel shows next: a file, another app, this app's new input. */
  onTarget: (next: PanelTarget) => void;
  /** The host's own navigation, for every other link. */
  onNavigate?: (params: Record<string, string>) => boolean | void;
  onClose: () => void;
}) {
  // Read again after a change to what is live: the chip and the version shown follow.
  const [again, setAgain] = useState(0);
  const [reload, setReload] = useState(0);
  const { app, entry } = useListedApp(props.target.app, again);
  const mayRelease = useMayRelease();
  const toolInput = appToolInput(props.target.input);
  const onNavigate = (params: Record<string, string>) => {
    const next = panelTarget(params, app ? [app, props.beside] : [props.beside]);
    if (next) {
      props.onTarget(next);
      return true;
    }
    // A link to itself: its input, in place (the host sends it; the
    // target follows so a re-render keeps it) — unless it asks to be the page.
    if (app && !pageOpen(params) && namesApp(params["app"], app)) {
      props.onTarget({ app: props.target.app, ...(params["input"] ? { input: params["input"] } : {}) });
      return true;
    }
    return props.onNavigate ? props.onNavigate(params) : false;
  };
  const title = entry?.title || app?.name || props.target.app;
  // A local app's versions, to look at, and — for anyone but a member — to
  // make live (plans/jamie-app.md §5.2): a host's ticket names the role, and
  // strut refuses a member's session `PUT /apps/:name/active` anyway.
  const chip = app && entry && !app.peer ? panelChip(app.version, entry) : null;
  const [versionsOpen, setVersionsOpen] = useState(false);
  useEffect(() => setVersionsOpen(false), [props.target.app]);
  const tabHref = panelAppTabAddress(location.href, props.target, props.theme);
  // Opened with this page as its opener so the new tab copies sessionStorage
  // (the key and person from ?key= or an embedding host) and opens signed in,
  // then cut loose — matching `app-host.ts`'s `open=tab`.
  const openTab = (e: MouseEvent) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    const w = window.open(tabHref, "_blank");
    if (w) w.opener = null;
  };
  return (
    <div class="app-panel-app">
      <div class="app-panel-head">
        <span class="app-panel-title" title={title}>{title}</span>
        {app && chip ? (
          <span class="app-panel-sub">
            <button
              type="button"
              class={`app-version-chip${versionsOpen ? " is-active" : ""}`}
              aria-expanded={versionsOpen}
              title="Look at another version"
              onClick={() => setVersionsOpen((o) => !o)}
            >
              {chip.label}
              {chip.drafts > 0 && <span class="app-version-drafts">{chip.drafts} draft{chip.drafts === 1 ? "" : "s"}</span>}
              <span class="app-version-caret" aria-hidden="true">▾</span>
            </button>
          </span>
        ) : (
          <span class="app-panel-sub">{app ? `${app.peer ? `@${app.peer} · ` : ""}${app.name} ${app.version}` : ""}</span>
        )}
        <span class="app-panel-actions">
          <button
            type="button"
            class="copy-btn"
            onClick={() => { setAgain((n) => n + 1); setReload((n) => n + 1); }}
            aria-label="Reload"
            title="Reload"
          >
            <ReloadIcon size={12} />
          </button>
          <ShareLinkButton url={panelAppTabAddress(location.href, props.target)} label={`Share ${title}`} size={12} />
          <a
            class="copy-btn"
            href={tabHref}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open in new tab"
            title="Open in new tab"
            onClick={openTab}
          >
            <ExternalIcon size={12} />
          </a>
          <button class="copy-btn" onClick={props.onClose} aria-label="Close" title="Close"><CloseIcon /></button>
        </span>
      </div>
      {versionsOpen && app && entry && (
        <PanelVersions
          name={app.name}
          shown={app.version}
          mayRelease={mayRelease}
          onView={(version) => {
            setVersionsOpen(false);
            props.onTarget({ app: panelKey(app.name, version, entry.activeVersion) });
          }}
          onChanged={() => {
            // What everyone opens changed: show it, as the full UI's frame
            // does, under the chip that now says so.
            setVersionsOpen(false);
            setAgain((n) => n + 1);
            props.onTarget({ app: app.name });
          }}
        />
      )}
      <div class="app-panel-body">
        {app
          ? <AppHost
              key={`${app.peer ?? ""}/${app.name}@${app.version}`}
              app={app}
              reload={reload}
              onNavigate={onNavigate}
              {...(props.theme ? { theme: props.theme } : {})}
              {...(toolInput ? { toolInput } : {})}
            />
          : <div class="empty">{entry === null ? `No app "${props.target.app}"` : "Loading the app…"}</div>}
      </div>
    </div>
  );
}

/** Whether this page may change what people open: anyone but a member (a
 *  host's ticket names the role). Unknown until the session answers, and
 *  no controls till then. */
function useMayRelease(): boolean {
  const [may, setMay] = useState(false);
  useEffect(() => {
    let on = true;
    void api.pageSession.then((s) => on && setMay(s?.role !== "member"));
    return () => {
      on = false;
    };
  }, []);
  return may;
}

/** A local app's versions under the panel's bar, newest first, each in its
 *  state: a click shows that version here. For anyone who may
 *  (`mayRelease`), the app's mode and each row's Make live or Restore, as
 *  the full UI's Versions flyout has them; each asks first, in the list. */
function PanelVersions(props: {
  name: string;
  shown: string;
  mayRelease: boolean;
  onView: (version: string) => void;
  /** What is live changed: the panel closes this list and shows it. */
  onChanged: () => void;
}) {
  const [data, setData] = useState<api.AppVersionsResponse | null>(null);
  const [error, setError] = useState("");
  /** The change asking to be confirmed: a row's version, or "mode". */
  const [asking, setAsking] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** A refusal, and — for a Restore the server refused — the version to make live instead. */
  const [failed, setFailed] = useState<{ message: string; instead?: string } | null>(null);
  useEffect(() => {
    let on = true;
    api.getAppVersions(props.name)
      .then((d) => on && setData(d))
      .catch((err) => on && setError(errorMessage(err)));
    return () => {
      on = false;
    };
  }, [props.name]);

  const change = async (target: LiveChange["target"], instead?: string) => {
    setBusy(true);
    setFailed(null);
    setAsking(null);
    try {
      await api.setAppLive(props.name, target);
      props.onChanged();
    } catch (err) {
      setFailed({ message: errorMessage(err), ...(instead ? { instead } : {}) });
    } finally {
      setBusy(false);
    }
  };

  const rows = data ? appVersionRows(data) : null;
  const may = props.mayRelease && !!data && !isSeeded(data);
  const mode = data && may ? modeChange(data) : null;
  const release = data ? liveRelease(data) : undefined;
  /** The trigger, and under it while asking, the note and the confirm. */
  const ask = (key: string, c: LiveChange) => (
    <>
      <button
        type="button"
        class={`btn btn-sm app-panel-change${asking === key ? " is-active" : ""}`}
        aria-expanded={asking === key}
        disabled={busy}
        onClick={() => setAsking((a) => (a === key ? null : key))}
      >{c.label}</button>
      {asking === key && (
        <div class="app-panel-ask">
          <span class="confirm-note">{c.note}</span>
          <button type="button" class="btn btn-sm" onClick={() => setAsking(null)}>Cancel</button>
          <button type="button" class="btn btn-sm btn-primary" onClick={() => void change(c.target, c.restores)}>{c.confirmLabel}</button>
        </div>
      )}
    </>
  );
  return (
    <div class="app-panel-versions" aria-label="Versions">
      {error && <div class="auto-error">{error}</div>}
      {!rows && !error && <div class="empty">Loading…</div>}
      {data && mode && (
        <div class="app-panel-version-row app-panel-mode">
          <span class="app-panel-mode-now">
            {isHeld(data.live)
              ? `Held at ${data.active}${release ? ` since ${when(release.createdAt)}` : ""}`
              : "Every publish goes live"}
          </span>
          {ask("mode", mode)}
        </div>
      )}
      {failed && (
        <div class="auto-error">
          {failed.message}
          {failed.instead && (
            <div class="app-versions-instead">
              <button type="button" class="btn btn-sm" disabled={busy} onClick={() => void change({ version: failed.instead! })}>
                Make {failed.instead} live as it is now
              </button>
            </div>
          )}
        </div>
      )}
      {rows?.map((r) => {
        const c = may ? rowChange(r, data!.live) : null;
        return (
          <div key={r.version} class="app-panel-version-row">
            <button
              type="button"
              class={`app-panel-version${r.version === props.shown ? " is-current" : ""}`}
              aria-current={r.version === props.shown || undefined}
              title={r.version === props.shown ? "Shown here" : `Show ${r.version} here`}
              onClick={() => props.onView(r.version)}
            >
              <span class="app-panel-version-name">{r.version}</span>
              {r.state && <span class={`app-version-state is-${r.state}`}>{STATE_LABEL[r.state]}</span>}
              {r.summary && <span class="app-panel-version-summary" title={r.summary}>{r.summary}</span>}
              <span class="app-panel-version-when">{when(r.createdAt)}</span>
            </button>
            {c && ask(r.version, c)}
          </div>
        );
      })}
      {rows && !may && (
        <div class="app-panel-versions-note">
          {data && isSeeded(data)
            ? "Seeded by strut: every start makes its committed version live."
            : "Viewing only. Making a version live is done where the apps are managed."}
        </div>
      )}
    </div>
  );
}
