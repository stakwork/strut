/**
 * The WEB driver (docs/apps.md "Web journeys"): a `JourneyDriver` over plain
 * pages of strut's own browser (BrowserService) — a web app at a URL, where
 * ./driver.ts drives an app in strut's host. Strut knows nothing of what
 * serves the app: it is handed LINKS, each a URL or a function that gives a
 * fresh one for each browser session (a link that sets a cookie the first
 * time it is opened).
 *
 * - A session (a browser context of its own) per persona. A session walks
 *   in through a link the first time it needs it, then opens paths on it.
 * - Once a person has signed in (their sign-in steps, or a link that lands
 *   signed in), their storage state is kept: another session of theirs
 *   (`admin@2`, a second device) starts signed in.
 * - A target is looked for in the page and in every frame in it, so an app
 *   its host frames needs nothing special.
 */
import { basename, extname } from "node:path";
import type { Frame, Locator, Page } from "playwright-core";
import { SLOW_NETWORK_MS, flattenObs, type BrowserService, type HostedNetwork, type Viewport } from "../browser/service.js";
import { urlMatches } from "../browser/verdict.js";
import { atPath, personaName, webOpenOf, type WebPersona } from "./journey.js";
import { APP_BACK, tapCandidates, visible } from "./driver.js";
import { sameValue, type Expectations, type JourneyDriver, type Looked } from "./play.js";

/** The main link's name: what `open: /path` opens a path on, and the one
 *  link every run is given — named as a job's `urls` name the address of
 *  what it holds. */
export const MAIN_LINK = "pod";

/** A link: a URL, or a function giving a fresh one for each browser session. */
export type WebLink = string | (() => Promise<string>);

/** How long a step waits for its target by default; the first open waits
 *  longer (a dev server compiles on its first request). */
export const WEB_WAIT_MS = 20_000;
export const WEB_FIRST_OPEN_MS = 60_000;

export interface WebDriverOptions {
  browser: BrowserService;
  /** The browser sessions' prefix: one session per persona under it. */
  key: string;
  links: Record<string, WebLink>;
  viewport: Viewport;
  /** A fixture's bytes, by its path in the journeys folder. */
  fixture(rel: string): Promise<Uint8Array | undefined>;
  location?: { latitude: number; longitude: number };
  /** A step's wait (`WEB_WAIT_MS`); the first open waits at least `WEB_FIRST_OPEN_MS`. */
  timeoutMs?: number;
}

export type WebDriver = JourneyDriver<WebPersona> & { close(): Promise<void> };

interface Session {
  name: string;
  key: string;
  /** Each link it walked in through: the URL it was given. */
  bases: Map<string, string>;
  network: HostedNetwork;
  routed: boolean;
}

export function webDriver(o: WebDriverOptions): WebDriver {
  const ms = o.timeoutMs ?? WEB_WAIT_MS;
  const firstMs = Math.max(WEB_FIRST_OPEN_MS, ms);
  const sessions = new Map<string, Session>();
  /** A person's storage state, once they signed in. */
  const states = new Map<string, unknown>();
  let current: Session | undefined;
  let opened = false;
  const now = () => current ?? fail("no persona yet");
  const inPage = <T>(verb: string, fn: (page: Page, wait: number) => Promise<T>, timeoutMs = ms) => o.browser.withPage(now().key, verb, timeoutMs, fn);
  const keep = async () => void states.set(personaName(now().name), await inPage("state", (page) => page.context().storageState()));
  const settled = () => inPage("settle", (page) => page.waitForLoadState("domcontentloaded").catch(() => undefined).then(() => page.waitForTimeout(150))).catch(() => undefined);

  const navigate = async (url: string, wait: number) => {
    const r = await o.browser.goto(now().key, { url, timeoutMs: wait });
    if (r.status >= 400) throw new Error(`${url} answered HTTP ${r.status}`);
  };
  /** Go to `path` on link `name`, walking in through the link first in a
   *  session that has not yet. */
  const go = async (name: string, path: string, wait: number) => {
    const s = now();
    let base = s.bases.get(name);
    if (base === undefined) {
      const link = o.links[name];
      if (link === undefined) throw new Error(`no link "${name}" (this run has ${Object.keys(o.links).join(", ")})`);
      base = typeof link === "string" ? link : await link();
      await navigate(base, firstMs);
      s.bases.set(name, base);
    }
    const url = new URL(path, base).toString();
    if ((await inPage("url", async (page) => page.url())) !== url) await navigate(url, wait);
  };

  const driver: WebDriver = {
    async as(p) {
      const known = sessions.get(p.name);
      if (known) return void (current = known);
      const state = states.get(personaName(p.name));
      const s: Session = { name: p.name, key: `${o.key}/${p.name}`, bases: new Map(), network: "normal", routed: false };
      sessions.set(p.name, s);
      current = s;
      await o.browser.page(s.key, { viewport: o.viewport, ...(state ? { storageState: state } : {}) });
      if (o.location) {
        const at = o.location;
        await inPage("location", async (page) => {
          await page.context().grantPermissions(["geolocation"]);
          await page.context().setGeolocation(at);
        });
      }
      if (p.link && state === undefined) {
        await go(p.link.name ?? MAIN_LINK, p.link.path, firstMs);
        await keep();
      }
    },
    signedIn: keep,
    async open(arg) {
      const { link, path } = webOpenOf(arg, MAIN_LINK);
      await go(link, path, opened ? ms : firstMs);
      opened = true;
      await settled();
    },
    async tap(t) {
      const q = typeof t === "string" ? { text: t } : t;
      await inPage("tap", async (page, wait) => {
        const left = clock(wait);
        const loc = await findIn(page, (f) => tapCandidates(f, q), left, () => `nothing to tap that says "${q.text ?? q.selector}"${q.near ? ` near "${q.near}"` : ""}`);
        await loc.click({ timeout: left() });
      });
      await settled();
    },
    async fill(f) {
      await inPage("fill", async (page, wait) => {
        const left = clock(wait);
        const loc = await findIn(
          page,
          (fr) => [f.selector ? fr.locator(f.selector) : f.label ? fr.getByLabel(f.label) : fr.getByPlaceholder(f.placeholder!)],
          left,
          () => `no field ${f.selector ?? `"${f.label ?? f.placeholder}"`}`,
        );
        await loc.fill(f.value, { timeout: left() });
      });
    },
    async press(p) {
      const k = typeof p === "string" ? { key: p } : p;
      await inPage("press", async (page, wait) => {
        if (!k.selector) return page.keyboard.press(k.key);
        const left = clock(wait);
        const loc = await findIn(page, (f) => [f.locator(k.selector!)], left, () => `no element ${k.selector}`);
        await loc.press(k.key, { timeout: left() });
      });
      await settled();
    },
    async wait(w) {
      if (typeof w === "number") return sleep(w);
      const q = typeof w === "string" ? { text: w } : w;
      if (q.ms !== undefined && !q.text && !q.selector) return sleep(q.ms);
      const t = q.ms ?? ms;
      await inPage("wait", async (page) => void (await findIn(page, (f) => [q.selector ? f.locator(q.selector) : f.getByText(q.text!)], clock(t), () => `"${q.text ?? q.selector}" never showed`)), t);
    },
    async scroll(sc) {
      await inPage("scroll", async (page, wait) => {
        if (typeof sc === "object" && sc.selector) {
          const left = clock(wait);
          const loc = await findIn(page, (f) => [f.locator(sc.selector!)], left, () => `no element ${sc.selector}`, { hidden: true });
          return loc.scrollIntoViewIfNeeded({ timeout: left() });
        }
        // As a person scrolls: the wheel over the middle of the page, so a
        // framed app or a scrolling panel moves too.
        const dy = typeof sc === "object" ? sc.dy ?? 600 : sc === "up" ? -600 : 600;
        const v = page.viewportSize() ?? o.viewport;
        await page.mouse.move(v.width / 2, v.height / 2);
        await page.mouse.wheel(0, dy);
        await page.waitForTimeout(150);
      });
    },
    async back(where) {
      if (where === "app") return driver.tap({ selector: APP_BACK });
      await inPage("back", (page, wait) => page.goBack({ waitUntil: "domcontentloaded", timeout: wait }).then(() => undefined));
      await settled();
    },
    async reload() {
      await inPage("reload", (page, wait) => page.reload({ waitUntil: "domcontentloaded", timeout: wait }).then(() => undefined));
      await settled();
    },
    async network(mode) {
      const s = now();
      s.network = mode;
      await inPage("network", async (page) => {
        const context = page.context();
        await context.setOffline(mode === "offline");
        if (mode !== "slow" || s.routed) return;
        s.routed = true;
        await context.route("**/*", async (route) => {
          if (s.network === "slow") await sleep(SLOW_NETWORK_MS);
          await route.fallback();
        });
      });
    },
    async upload(u) {
      const bytes = await o.fixture(u.file);
      if (!bytes) throw new Error(`no fixture "${u.file}" in journeys/`);
      const file = { name: basename(u.file), mimeType: mediaTypeOf(u.file), buffer: Buffer.from(bytes) };
      await inPage("upload", async (page, wait) => {
        const left = clock(wait);
        for (;;) {
          // A file field by its label or selector — a hidden one too, which
          // a styled picker is — else what opens the file chooser.
          const field = await firstIn(page, (f) => [(u.selector ? f.locator(u.selector) : f.getByLabel(u.label!)).and(f.locator('input[type="file"]'))], { hidden: true });
          if (field) return field.setInputFiles(file, { timeout: left() });
          const opener = await firstIn(page, (f) => (u.selector ? [f.locator(u.selector)] : tapCandidates(f, { text: u.label! })));
          if (opener) {
            const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: left() }), opener.click({ timeout: left() })]);
            return chooser.setFiles(file);
          }
          if (left() <= 0) throw new Error(`no file field ${u.selector ?? `labelled "${u.label}"`}`);
          await page.waitForTimeout(150);
        }
      });
      await settled();
    },
    async expect(e: Expectations) {
      const deadline = Date.now() + (e.timeoutMs ?? ms);
      let missing: string[];
      for (;;) {
        missing = await inPage("expect", (page) => unmet(page, e));
        if (!missing.length || Date.now() >= deadline) break;
        await sleep(250);
      }
      if (e.no_errors) {
        const errors = flattenObs(o.browser.observe(now().key));
        if (errors.length) missing.push(`no errors, got: ${errors.slice(0, 3).join(" | ")}`);
      }
      return missing;
    },
    hasPage: () => Boolean(current && current.bases.size > 0),
    async look(): Promise<Looked> {
      return inPage("look", async (page, wait) => {
        const png = await page.screenshot({ type: "png", scale: "css", timeout: wait });
        const texts: string[] = [];
        for (const f of page.frames()) texts.push(await f.locator("body").innerText({ timeout: 2_000 }).catch(() => ""));
        return { png, text: texts.filter(Boolean).join("\n"), url: page.url() };
      });
    },
    async close() {
      for (const s of sessions.values()) await o.browser.dispose(s.key).catch(() => undefined);
    },
  };
  return driver;
}

/**
 * Open each link once before the first journey and wait for it to answer —
 * through a 5xx (an app still starting) up to the first open's wait — so a
 * dev server compiling on its first request does it for no journey. Best
 * effort: a link that never answers fails the journeys that open it, each
 * saying what it saw.
 */
export async function warmUp(browser: BrowserService, links: Record<string, WebLink>, key: string, waitMs = WEB_FIRST_OPEN_MS): Promise<void> {
  for (const [name, link] of Object.entries(links)) {
    const k = `${key}/${name}`;
    const left = clock(waitMs);
    try {
      await browser.page(k);
      const url = typeof link === "string" ? link : await link();
      while ((await browser.goto(k, { url, timeoutMs: Math.max(1_000, left()) }).catch(() => ({ status: 599 }))).status >= 500 && left() > 0) await sleep(2_000);
    } catch {
      // The journeys that open it say what they saw.
    } finally {
      await browser.dispose(k).catch(() => undefined);
    }
  }
}

/** What the web runner needs of a browser: a driver per journey, and the
 *  warm-up — strut's own BrowserService, or a stand-in in a test. */
export interface WebBrowser {
  driver(o: Omit<WebDriverOptions, "browser">): WebDriver;
  warm(links: Record<string, WebLink>, key: string): Promise<void>;
}

export function webBrowser(browser: BrowserService): WebBrowser {
  return { driver: (o) => webDriver({ ...o, browser }), warm: (links, key) => warmUp(browser, links, key) };
}

/** The time left of `wait` ms from now, at each call. */
function clock(wait: number): () => number {
  const until = Date.now() + wait;
  return () => Math.max(0, until - Date.now());
}

/** The first match in the page or any frame in it (the page first):
 *  visible, unless `hidden` takes a hidden one too. */
async function firstIn(page: Page, make: (f: Frame) => Locator[], o: { hidden?: boolean } = {}): Promise<Locator | undefined> {
  for (const f of page.frames()) {
    if (f.isDetached()) continue;
    for (const loc of make(f)) {
      const l = o.hidden ? loc.first() : visible(loc);
      if (await l.count().catch(() => 0)) return l;
    }
  }
  return undefined;
}

/** `firstIn`, waiting until `left` runs out. */
async function findIn(page: Page, make: (f: Frame) => Locator[], left: () => number, nothing: () => string, o: { hidden?: boolean } = {}): Promise<Locator> {
  for (;;) {
    const found = await firstIn(page, make, o);
    if (found) return found;
    if (left() <= 0) throw new Error(nothing());
    await page.waitForTimeout(150);
  }
}

/** The expectations that do not hold now. */
async function unmet(page: Page, e: Expectations): Promise<string[]> {
  const out: string[] = [];
  if (e.url !== undefined && !urlMatches(page.url(), e.url)) out.push(`the page at ${e.url} (it is at ${page.url()})`);
  const shown = async (make: (f: Frame) => Locator) => Boolean(await firstIn(page, (f) => [make(f)]));
  for (const t of e.text ?? []) if (!(await shown((f) => f.getByText(t)))) out.push(`"${t}" on screen`);
  for (const t of e.no_text ?? []) if (await shown((f) => f.getByText(t))) out.push(`no "${t}" on screen`);
  for (const s of e.selector ?? []) if (!(await shown((f) => f.locator(s)))) out.push(`an element ${s}`);
  if (e.debug) {
    const debug = await page
      .evaluate(() => {
        const w = window as { __debug?: unknown };
        const v = typeof w.__debug === "function" ? (w.__debug as () => unknown)() : w.__debug;
        return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
      })
      .catch(() => undefined);
    for (const [path, want] of Object.entries(e.debug)) {
      if (!sameValue(atPath(debug, path), want)) out.push(`__debug.${path} = ${JSON.stringify(want)} (is ${JSON.stringify(atPath(debug, path)) ?? "nothing"})`);
    }
  }
  return out;
}

const MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
};

function mediaTypeOf(file: string): string {
  return MEDIA[extname(file).toLowerCase()] ?? "application/octet-stream";
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function fail(message: string): never {
  throw new Error(message);
}
