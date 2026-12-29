// ── The app host's pure parts (plans/apps.md §7.3) ─────────────────────────
// What ./app-host decides without the bridge: where a page's `ui/open-link`
// leads, and what its `ui/message` becomes in the builder chat. Kept apart
// from ./app-host, which imports the MCP packages, so the root test run —
// which installs no web/node_modules — can test them. So are the side
// panel's (plans/jamie-app.md §4): which links open beside the app.
import { isServedFilePath } from "@strut/kit/folds";

/** The deep-link params a strut link may carry (./embed). `input` rides
 *  beside `app`: what the app is opened with, and `open=page` asks for it
 *  as the page rather than beside it (@strut/kit `appLink`'s option).
 *  `artifact` is a served file, and `hold` beside `job` what the job holds
 *  at an address, which the app host opens in its side panel
 *  (`panelTarget`). */
const STRUT_PARAMS = new Set(["wf", "run", "v", "job", "hold", "app", "input", "open", "chat", "conversation", "artifact", "title", "gallery", "url"]);

/** One served image in a gallery passed beside `?artifact=` (`?gallery=`). */
export interface ArtifactGalleryItem {
  path: string;
  title?: string;
}

/** Parse a `?gallery=` JSON list into validated served-file entries; undefined
 *  when malformed or fewer than two valid items remain. */
export function parseArtifactGallery(raw: string | null | undefined): ArtifactGalleryItem[] | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  const items: ArtifactGalleryItem[] = [];
  for (const entry of parsed) {
    if (items.length >= 200) break;
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const path = typeof rec["p"] === "string" ? rec["p"] : typeof rec["path"] === "string" ? rec["path"] : "";
    if (!path || !isServedFilePath(path)) continue;
    const rawTitle = typeof rec["t"] === "string" ? rec["t"] : typeof rec["title"] === "string" ? rec["title"] : "";
    const title = rawTitle.trim();
    items.push(title ? { path, title } : { path });
  }
  return items.length > 1 ? items : undefined;
}

/** Where `ui/open-link` leads: the SPA's own navigation for a link to THIS
 *  strut (the same origin and mount, carrying strut's deep-link params —
 *  `?wf=`, `?run=`, `?job=`, `?app=` with its `input`), a new tab for
 *  anything else. Pure: `here` is the page's own location. */
export function strutLink(url: string, here: { origin: string; pathname: string }): Record<string, string> | null {
  let u: URL;
  try {
    u = new URL(url, `${here.origin}${here.pathname}`);
  } catch {
    return null;
  }
  if (u.origin !== here.origin) return null;
  const mount = here.pathname.replace(/\/[^/]*$/, "/");
  const path = u.pathname.endsWith("/") ? u.pathname : `${u.pathname}/`;
  if (path !== mount && u.pathname !== here.pathname) return null;
  const params: Record<string, string> = {};
  for (const [k, v] of u.searchParams) if (STRUT_PARAMS.has(k) && v) params[k] = v;
  return Object.keys(params).length ? params : null;
}

/** What `?input=` opens an app with (plans/apps.md §7.1): the app's own
 *  query string inside the one param, read back as flat strings —
 *  `view=%2Fruns&run=123` is `{ view: "/runs", run: "123" }` — which the
 *  host sends as `ui/notifications/tool-input`. The keys are the app's: a
 *  host copies the value and never reads it. Undefined for no value, or
 *  one with no keys. */
export function appToolInput(input: string | null | undefined): Record<string, string> | undefined {
  if (!input) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(input)) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

/** This strut UI's base address — `href`'s origin and pathname, with every
 *  query param and fragment dropped — handed to signed-in apps as `strut/ui`
 *  so they can build standalone links to strut artifacts and apps. */
export function uiBaseAddress(href: string): string {
  const url = new URL(href);
  return new URL(url.pathname, url.origin).href;
}

/** The standalone URL for one served file artifact: this UI's origin and
 *  pathname with `?artifact=<path>&solo=1` (plus `&title=` when set), opening
 *  the artifact alone without the sidebar or chat. */
export function artifactSoloAddress(href: string, path: string, title?: string): string {
  const url = new URL(href);
  const page = new URL(url.pathname, url.origin);
  page.searchParams.set("artifact", path);
  if (title?.trim()) page.searchParams.set("title", title.trim());
  page.searchParams.set("solo", "1");
  return page.href;
}

/** The address a person opens app `key` on in this UI — `href`'s page
 *  (origin and path) with `?app=<key>` alone, every other param dropped —
 *  which the app builds its links to paste on (`strut/page`, @strut/kit
 *  `useShareLink`). */
export function appPageAddress(href: string, key: string): string {
  const url = new URL(href);
  const page = new URL(url.pathname, url.origin);
  page.searchParams.set("app", key);
  return page.href;
}

/** The address a new tab opens a side panel's app on: this page's origin
 *  and path with `?app=<key>&solo=1`, plus `input` and `theme` when set.
 *  Every other param (the page beside it, `apps`, `embed_page`) is dropped. */
export function panelAppTabAddress(href: string, target: { app: string; input?: string }, theme?: "light" | "dark"): string {
  const url = new URL(href);
  const page = new URL(url.pathname, url.origin);
  page.searchParams.set("app", target.app);
  if (target.input) page.searchParams.set("input", target.input);
  page.searchParams.set("solo", "1");
  if (theme) page.searchParams.set("theme", theme);
  return page.href;
}

/** A strut link from a PEER's app, as this strut's UI follows it. The page
 *  names apps and files where it lives, so `app=<name>` is that peer's
 *  `@<peer>/<name>`, its `input` kept, and `artifact=<served path>` that
 *  path read through the peer, `/peers/<peer>/…` (a path already behind
 *  the peer's own hops goes one hop further). Anything else — a workflow, a
 *  run, a job, an app on the peer's own peer, a path that is not a served
 *  file — is the peer's to open: null. */
export function peerAppLink(params: Record<string, string>, peer: string): Record<string, string> | null {
  const artifact = params["artifact"];
  if (artifact) {
    if (!isServedFilePath(artifact)) return null;
    const prefix = `/peers/${encodeURIComponent(peer)}`;
    const gallery = parseArtifactGallery(params["gallery"]);
    const peerGallery = gallery
      ? JSON.stringify(gallery.map((g) => (g.title ? { p: `${prefix}${g.path}`, t: g.title } : { p: `${prefix}${g.path}` })))
      : undefined;
    return {
      artifact: `${prefix}${artifact}`,
      ...(params["title"] ? { title: params["title"] } : {}),
      ...(peerGallery ? { gallery: peerGallery } : {}),
      ...(params["open"] ? { open: params["open"] } : {}),
    };
  }
  const webUrl = frameableWebUrl(params["url"]);
  if (webUrl) return { url: webUrl, ...(params["open"] ? { open: params["open"] } : {}) };
  const app = params["app"];
  if (!app || app.startsWith("@")) return null;
  return { app: `@${peer}/${app}`, ...(params["input"] ? { input: params["input"] } : {}), ...(params["open"] ? { open: params["open"] } : {}) };
}

/** What a hosted app's link shows in the side panel beside it
 *  (plans/jamie-app.md §4): a served file, through the artifact viewer;
 *  another app — a peer's too — with what it is opened with; what a job
 *  holds at an address (a pod's app), by the job and the hold's kind; or an
 *  external web URL (`?url=https://…`). */
export type PanelTarget =
  | { artifact: string; title?: string; gallery?: ArtifactGalleryItem[]; conversation?: string }
  | { app: string; input?: string }
  | { job: string; hold: string }
  | { url: string };

/** Which of a hosted app's strut links open in the side panel, and with
 *  what: `?artifact=<path>` when the path is a served file
 *  (`isServedFilePath`: a job's files or a run's artifacts, here or behind
 *  `/peers/<id>` hops), `?job=<id>&hold=<kind>` for what a job holds at an
 *  address — the host reads the address from the job, never from the link
 *  — else `?app=<key>` for an app not on screen. Null for everything else,
 *  which the host follows as it did before the panel: a link to an app
 *  `onScreen` (the page itself — and, from the panel, the panel's own app —
 *  whose input goes to it in place), an app link with `open=page` (that
 *  app as the page, `pageOpen`), a workflow, a run, a job alone, a path
 *  strut does not serve. `params` as `strutLink` reads them, a peer's
 *  page's mapped first (`peerAppLink`, which keeps no job). */
export function panelTarget(params: Record<string, string>, onScreen: { name: string; version: string; peer?: string }[]): PanelTarget | null {
  if (tabOpen(params) || artifactDownload(params)) return null;
  const artifact = params["artifact"];
  if (artifact && isServedFilePath(artifact)) {
    const gallery = parseArtifactGallery(params["gallery"]);
    const conversation = params["conversation"]?.trim() || undefined;
    return {
      artifact,
      ...(params["title"] ? { title: params["title"] } : {}),
      ...(gallery ? { gallery } : {}),
      ...(conversation ? { conversation } : {}),
    };
  }
  const job = params["job"];
  const hold = params["hold"];
  if (job && hold) return { job, hold };
  const webUrl = frameableWebUrl(params["url"]);
  if (webUrl) return { url: webUrl };
  const app = params["app"];
  if (!app || !parseAppKey(app) || pageOpen(params) || onScreen.some((a) => namesApp(app, a))) return null;
  return { app, ...(params["input"] ? { input: params["input"] } : {}) };
}

/** Whether the side panel opens `target` now. The app writes a web address,
 *  query and all, and opening it sends that to its site, so one opens only
 *  just after the person's click (`person`: this page's
 *  `navigator.userActivation`, which a click inside the app's sandboxed frame
 *  sets too). A file, an app or a job's hold only names something here. */
export function panelOpens(target: PanelTarget, person: { isActive: boolean } | undefined): boolean {
  return !("url" in target) || !!person?.isActive;
}

/** An external web URL suitable for the side panel: `http:` or `https:` only,
 *  and — when `origin` is given — never this page's own origin. */
export function frameableWebUrl(url: string | undefined, origin?: string): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (origin && u.origin === origin) return null;
  return u.href;
}

/** Parse an address entered in the web side panel's address bar: an `http(s)`
 *  URL or bare hostname (defaulting to `https://`, or `http://` for local
 *  hosts). Null for anything else (never `javascript:` or `data:`). */
export function webNavigation(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  let typed = text;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    if (BARE_HOST.test(text)) typed = `${LOCAL_HOST.test(text) ? "http" : "https"}://${text}`;
    else return null;
  }
  return frameableWebUrl(typed);
}

/** The address of a job's hold as the side panel frames it: http(s), and
 *  never this page's own origin — the frame keeps its scripts and its own
 *  origin (its cookies), which on this origin would be this page's. Null
 *  for anything else, and for no address (the hold is gone). */
export function frameableHold(url: string | undefined, origin: string): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  return u.origin === origin ? null : u.href;
}

/** What the hold panel's address bar shows for the address it frames
 *  (`at`, the hold's own address by default): the hold's origin and "/"
 *  for the hold's address, never the rest of it, since a pod's is a
 *  sign-in link whose path is its token (`/_pods/open/<token>`); an address
 *  typed since (`holdNavigation`, always on the hold's origin) as it is. */
export function holdAddress(holdUrl: string, at: string = holdUrl): string {
  let origin: string;
  try {
    origin = new URL(holdUrl).origin;
  } catch {
    return "";
  }
  return at === holdUrl ? `${origin}/` : at;
}

/** A host as someone types one with no scheme (`github.com/x`, `localhost:3000`). */
const BARE_HOST = /^(localhost|\[[0-9a-f:.]+\]|[a-z0-9-]+(\.[a-z0-9-]+)+)(:\d+)?([/?#]|$)/i;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i;

/** Where an address typed in the hold panel's bar goes: in the frame when
 *  it is on the hold's own origin (a path, `/settings` or `settings`, is
 *  read against it) or on the origin of another of the job's addresses
 *  (`also`: a pod's other frontend), in a new tab when it is an http(s)
 *  address anywhere else (a bare host gets https, a local one http), and
 *  nowhere (null) for anything else: no `javascript:` or `data:` address
 *  reaches the frame or a tab. The panel frames only what the job holds. */
export function holdNavigation(input: string, holdUrl: string, also: readonly string[] = []): { frame: string } | { tab: string } | null {
  const text = input.trim();
  if (!text) return null;
  let origin: string;
  try {
    origin = new URL(holdUrl).origin;
  } catch {
    return null;
  }
  let typed = text;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && !text.startsWith("/")) {
    if (BARE_HOST.test(text)) typed = `${LOCAL_HOST.test(text) ? "http" : "https"}://${text}`;
    else if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  }
  let u: URL;
  try {
    u = new URL(typed, `${origin}/`);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const held = (a: string) => {
    try {
      return new URL(a).origin === u.origin;
    } catch {
      return false;
    }
  };
  return u.origin === origin || also.some(held) ? { frame: u.href } : { tab: u.href };
}

/** Where a link to ANOTHER app of this server's public view goes from a
 *  visitor's page alone (./components/SoloApp): this page's own address with
 *  that app and its `input` in place of this one's — `solo`, `public` and
 *  `theme` kept — and `back=<this app>` (none with `back: false`). Null for
 *  a link that names no plain app of this server: a peer's (`@peer/name`), a
 *  pinned version, or this app itself. Pure: `href` is the page's own. */
export function publicAppHop(params: Record<string, string>, current: string, href: string, o: { back?: boolean } = {}): string | null {
  const key = params["app"];
  const to = key ? parseAppKey(key) : null;
  if (!to || to.peer || to.version || to.name === current) return null;
  const url = new URL(href);
  url.searchParams.set("app", to.name);
  if (params["input"]) url.searchParams.set("input", params["input"]);
  else url.searchParams.delete("input");
  if (o.back === false) url.searchParams.delete("back");
  else url.searchParams.set("back", current);
  return url.href;
}

/** A link that asks to open an app as THE PAGE, not in the side panel
 *  (`open=page`, @strut/kit `appLink(name, input, { open: "page" })`):
 *  the app's key and what it is opened with. Null for any other link, and
 *  for one whose key names nothing. */
export function pageOpen(params: Record<string, string>): { app: string; input?: string } | null {
  const app = params["app"];
  if (params["open"] !== "page" || !app || !parseAppKey(app)) return null;
  return { app, ...(params["input"] ? { input: params["input"] } : {}) };
}

/** A link that asks to open in a NEW browser tab (`open=tab`, @strut/kit
 *  `appLink(name, input, { open: "tab" })`). */
export function tabOpen(params: Record<string, string>): boolean {
  return params["open"] === "tab";
}

/** A link that asks to DOWNLOAD a served file directly
 *  (`?artifact=<path>&open=download`) rather than opening it beside the app. */
export function artifactDownload(params: Record<string, string>): string | null {
  const artifact = params["artifact"];
  return params["open"] === "download" && artifact && isServedFilePath(artifact) ? artifact : null;
}

/** Where the page alone (./components/SoloApp) goes for app `to` as the
 *  page when no host frames it to ask (Peel's web view): this page's own
 *  address (`href`) with that app and its input in place of this one's,
 *  the rest (`solo`, `theme`) kept. */
export function soloPageAddress(href: string, to: { app: string; input?: string }): string {
  const url = new URL(href);
  url.searchParams.set("app", to.app);
  if (to.input) url.searchParams.set("input", to.input);
  else url.searchParams.delete("input");
  return url.href;
}

/** Whether a link's `app` key names the app on screen — its name and peer,
 *  and its version when the key pins one. */
export function namesApp(key: string | undefined, app: { name: string; version: string; peer?: string }): boolean {
  const to = key ? parseAppKey(key) : null;
  return !!to && to.name === app.name && to.peer === app.peer && (!to.version || to.version === app.version);
}

/** How the sidebar and `?app=` name an app: its name for one here,
 *  `@<peer>/<name>` for a peer's, hosted through the read-through
 *  (plans/apps.md §7.4). An app name never starts with `@` (the pin), so
 *  the two never meet. */
export function appKey(app: { name: string; peer?: string }): string {
  return app.peer ? `@${app.peer}/${app.name}` : app.name;
}

/** `appKey` read back: which app a key names, and on which peer — what
 *  the page alone (`?solo=1`) needs to read that one listing. A peer id has
 *  no `/`, so the name is everything after the first one. A key may end in
 *  `@vN`, the pin an import takes (`hive/ui@v3`): that version rather than
 *  the live one — a draft, for `app/look` — or in `@preview-<hex>`, an
 *  unpublished build `app/look { path }` hosts. Null for a key that names nothing
 *  (`@acme`, `@/x`, "", `bench@`). */
export function parseAppKey(key: string): { name: string; peer?: string; version?: string } | null {
  const pin = key.match(/^(.+)@(v\d+|preview-[0-9a-f]{12})$/);
  const version = pin?.[2];
  const rest = pin ? pin[1]! : key;
  if (!pin && /@[^/]*$/.test(key.slice(1))) return null;
  const at = version ? { version } : {};
  if (!rest.startsWith("@")) return rest ? { name: rest, ...at } : null;
  const slash = rest.indexOf("/");
  const peer = rest.slice(1, slash);
  const name = rest.slice(slash + 1);
  return slash > 0 && peer && name ? { name, peer, ...at } : null;
}

/** Is this version label a preview's (`app/look { path }`), not a `vN`? */
export const isPreviewVersion = (version: string | undefined): boolean => !!version && /^preview-[0-9a-f]{12}$/.test(version);

/** What `ui/message` from an app becomes in the builder chat: the text,
 *  prefixed with which app it is about — the builder edits the directory. */
export function appMessage(app: { name: string; version: string }, text: string): string {
  return `About the app "${app.name}" (${app.version}, open in front of me): ${text.trim()}`;
}

/** The standalone page's `&theme=`: what it hands the app (`light` or
 *  `dark`), for a host whose own page is light. Anything else: none, and
 *  the app is shown dark, as strut's UI is. */
export function soloTheme(param: string | null | undefined): "light" | "dark" | undefined {
  return param === "light" || param === "dark" ? param : undefined;
}

/** The standalone page's `&account=`: `none` suppresses strut's account
 *  overlay widget for a host client that manages identity itself. */
export function soloAccount(param: string | null | undefined): "none" | undefined {
  return param === "none" ? "none" : undefined;
}

/** Is a page's call its withdrawal, which the host's own sheet answers for a
 *  visitor signed in with this browser's key (plans/browser-workers.md)?
 *  `withdraw`: the page's worker step for it, strut's own `<package>/withdraw` or
 *  its package's (`worker:` in its app.yaml, @strut/kit `workerSteps`). */
export function isWithdrawal(p: { name?: string; arguments?: unknown }, withdraw: string): boolean {
  return p.name === "step_run" && (p.arguments as { type?: unknown } | undefined)?.type === withdraw;
}
