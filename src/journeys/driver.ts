/**
 * The journey DRIVER (plans/app-journeys.md "How it runs" 2–3): a
 * `JourneyDriver` over app/look's browser (BrowserService `hostApp`). Each
 * persona has a page of its own, strut's UI hosting the app as that person,
 * every request answered in process by the throwaway strut, with the host's
 * fakes in it (./fakes.ts). Verbs act in whichever app the host shows —
 * after a hop (`ui/open-link` to another app as the page) or the host's
 * Back as well — and a target is found the way a person finds it: by its
 * words, else a selector.
 */
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import type { Frame, FrameLocator, Locator, Page } from "playwright-core";
import { flattenObs, withoutHostRefusals, type BrowserService, type HostedNetwork, type StrutFetch, type Viewport } from "../browser/service.js";
import { atPath, openOf, type Persona } from "./journey.js";
import { CAMERA_GLOBAL } from "./fakes.js";
import type { CallRecorder } from "./calls.js";
import { sameValue, type Expectations, type JourneyDriver, type Looked, type TapTarget } from "./play.js";

/** How long a verb looks for its target, and an `expect` waits, by default. */
export const JOURNEY_WAIT_MS = 10_000;

export interface DriverOptions {
  browser: BrowserService;
  /** The browser sessions' prefix: one session per persona under it. */
  key: string;
  strut: StrutFetch;
  viewport: Viewport;
  /** The host's fakes (./fakes.ts `hostFakesScript`); a function gives
   *  each person's page its own (a scale run's phone: its visitor's session). */
  init: string | ((actor: string) => string);
  /** The app as the public view serves it, each persona a visitor (`&public=1`):
   *  a scale run's phone (src/scale/phone.ts). */
  visitor?: boolean;
  /** Told each page's session key once it shows the app: a scale run
   *  starts that page's screencast. */
  onOpen?: (key: string) => void | Promise<void>;
  /** The fake camera's photos, in order, as files. */
  photos: string[];
  timeoutMs?: number;
  /** Where each persona's `step_run` calls are logged (./calls.ts). */
  calls?: CallRecorder;
}

/** A driver, and the sessions to let go of when the journey ends. */
export function journeyDriver(o: DriverOptions): JourneyDriver & { close(): Promise<void>; keys(): string[] } {
  const ms = o.timeoutMs ?? JOURNEY_WAIT_MS;
  const sessions = new Map<string, { actor: string; network: HostedNetwork; opened: boolean }>();
  let current: string | undefined;
  let nextPhoto = 0;
  const key = () => {
    if (!current) throw new Error("no persona yet");
    return `${o.key}/${current}`;
  };
  const session = () => sessions.get(current!)!;
  const inPage = <T>(verb: string, fn: (page: Page, frame: FrameLocator, ms: number) => Promise<T>, timeoutMs = ms) =>
    o.browser.withHosted(key(), verb, timeoutMs, fn);
  /** The app frame shown now, once the host shows one again. */
  const shown = async () => {
    const s = await o.browser.hostedShown(key());
    if (s.hostError) throw new Error(`the host shows no app: ${s.hostError}`);
  };

  const driver: JourneyDriver & { close(): Promise<void>; keys(): string[] } = {
    async as(p: Persona & { name: string }) {
      current = p.name;
      if (!sessions.has(p.name)) sessions.set(p.name, { actor: p.actor, network: "normal", opened: false });
    },
    async open(arg) {
      const { app, input } = openOf(arg);
      const s = session();
      o.calls?.start();
      const first = !s.opened;
      const r = await o.browser.hostApp(
        key(),
        { strut: o.calls ? o.calls.wrap(o.strut, current!, s.actor) : o.strut, init: typeof o.init === "function" ? o.init(s.actor) : o.init, network: () => s.network },
        { name: app, actor: s.actor, viewport: o.viewport, ...(input ? { link: input } : {}), timeoutMs: ms * 3, ...(o.visitor ? { visitor: true } : {}) },
      );
      s.opened = true;
      if (first) await o.onOpen?.(key());
      if (r.hostError) throw new Error(`the host could not open ${app}: ${r.hostError}`);
      if (!r.rendered) throw new Error(`${app} drew nothing`);
    },
    async tap(t) {
      await inPage("tap", async (page, frame, wait) => {
        const loc = await find(page, frame, t, wait);
        // A person can tap a control that is turned off, and nothing happens:
        // the tap is made, and the next step says whether that was right. One
        // that turns on a moment later (a form's Save) is tapped once it does.
        if (await offFor(loc, DISABLED_GRACE_MS)) return;
        await loc.click({ timeout: wait });
      });
      await settled();
    },
    async fill(f) {
      await inPage("fill", async (page, frame, wait) => {
        const scope = await scopeOf(page, frame);
        const loc = f.selector ? scope.locator(f.selector) : f.label ? scope.getByLabel(f.label) : scope.getByPlaceholder(f.placeholder!);
        await visible(loc).fill(f.value, { timeout: wait });
      });
    },
    async press(p) {
      const k = typeof p === "string" ? { key: p } : p;
      await inPage("press", async (page, frame, wait) => {
        if (k.selector) return (await scopeOf(page, frame)).locator(k.selector).first().press(k.key, { timeout: wait });
        await page.keyboard.press(k.key);
      });
      await settled();
    },
    async wait(w) {
      if (typeof w === "number") return void (await new Promise((r) => setTimeout(r, w)));
      const q = typeof w === "string" ? { text: w } : w;
      if (q.ms !== undefined && !q.text && !q.selector) return void (await new Promise((r) => setTimeout(r, q.ms)));
      await inPage("wait", async (page, frame, wait) => {
        const scope = await scopeOf(page, frame);
        const loc = q.selector ? scope.locator(q.selector) : scope.getByText(q.text!);
        await visible(loc).waitFor({ state: "visible", timeout: q.ms ?? wait });
      }, q.ms ?? ms);
    },
    async scroll(sc) {
      await inPage("scroll", async (page, frame, wait) => {
        if (typeof sc === "object" && sc.selector) return (await scopeOf(page, frame)).locator(sc.selector).first().scrollIntoViewIfNeeded({ timeout: wait });
        const dy = typeof sc === "object" ? sc.dy ?? 600 : sc === "up" ? -600 : 600;
        await frame.locator(":root").evaluate((el, d) => el.ownerDocument.defaultView?.scrollBy(0, d), dy, { timeout: wait });
      });
    },
    async back(where) {
      if (where === "app") {
        // The app's own back arrow: what a person taps at its top left.
        await driver.tap({ selector: APP_BACK });
        return;
      }
      await inPage("back", async (page, _frame, wait) => {
        // The host's Back: the bar it draws when an app opened another, else its history.
        const bar = page.locator(".app-solo-back");
        if (await bar.isVisible()) await bar.click({ timeout: wait });
        else await page.goBack({ waitUntil: "commit", timeout: wait });
      });
      await shown();
      await settled();
    },
    async reload() {
      await inPage("reload", (page, _frame, wait) => page.reload({ waitUntil: "domcontentloaded", timeout: wait }).then(() => undefined), ms * 3);
      await shown();
      await settled();
    },
    async network(mode) {
      session().network = mode;
    },
    async shoot(n) {
      for (let i = 0; i < n; i++) {
        const file = o.photos[nextPhoto++];
        if (!file) throw new Error(`the fake camera has ${o.photos.length} photos, and the journey asked for photo ${nextPhoto}`);
        const dataUrl = `data:${mediaTypeOf(file)};base64,${(await readFile(file)).toString("base64")}`;
        await inPage("shoot", async (page, _frame, wait) => {
          const sheet = page.locator('[data-testid="camera-sheet"]');
          await sheet.waitFor({ state: "visible", timeout: wait });
          const before = await page.evaluate((g) => (window as unknown as Record<string, { state: { opened: number } }>)[g]!.state.opened, CAMERA_GLOBAL);
          const ask = await sheet.getAttribute("data-ask", { timeout: wait });
          await page.evaluate(([g, url]) => (window as unknown as Record<string, { show(u: string): Promise<void> }>)[g!]!.show(url!), [CAMERA_GLOBAL, dataUrl] as const);
          // A frame or two of the new photo reaches the video before the shutter.
          await page.waitForTimeout(250);
          await page.locator(".camera-shutter:not([disabled])").click({ timeout: wait });
          const use = page.locator(".camera-btn.is-primary");
          if (await use.isVisible().catch(() => false)) await use.click({ timeout: wait });
          // Handed over: the sheet closed, the page's next ask took the sheet
          // over (one tap a photo keeps it up between pages), or the page
          // asked again with a new camera.
          await page.waitForFunction(
            ([g, n, a]) => {
              const up = document.querySelector('[data-testid="camera-sheet"]');
              return !up || up.getAttribute("data-ask") !== a || (window as unknown as Record<string, { state: { opened: number } }>)[g as string]!.state.opened > (n as number);
            },
            [CAMERA_GLOBAL, before, ask] as const,
            { timeout: wait },
          );
        });
      }
      await settled();
    },
    async expect(e: Expectations) {
      const deadline = Date.now() + (e.timeoutMs ?? ms);
      let missing: string[] = [];
      for (;;) {
        missing = await inPage("expect", (page, frame) => unmet(page, frame, e));
        if (!missing.length || Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (e.no_errors) {
        const errors = withoutHostRefusals(flattenObs(o.browser.observe(key())));
        if (errors.length) missing.push(`no errors, got: ${errors.slice(0, 3).join(" | ")}`);
      }
      return missing;
    },
    hasPage: () => Boolean(current && sessions.get(current)?.opened),
    async look(): Promise<Looked> {
      return inPage("look", async (page, frame, wait) => {
        const png = await page.screenshot({ type: "png", scale: "css", timeout: wait });
        const text = await frame.locator("body").innerText({ timeout: wait }).catch(() => "");
        return { png, text, url: page.url(), ...appOf(page) };
      });
    },
    keys: () => [...sessions.keys()].map((p) => `${o.key}/${p}`),
    async close() {
      for (const k of driver.keys()) await o.browser.dispose(k).catch(() => undefined);
    },
  };

  /** Let the page's calls answer after an action (a short, bounded wait). */
  const settled = () => inPage("settle", (page) => page.waitForLoadState("domcontentloaded").catch(() => undefined).then(() => page.waitForTimeout(150))).catch(() => undefined);

  return driver;
}

/** The app the host shows: `?app=<name>[@vN]` on the host's address. */
function appOf(page: Page): { app?: string } {
  const key = new URL(page.url()).searchParams.get("app");
  return key ? { app: key.replace(/@[^/]*$/, "") } : {};
}

/** Where a verb looks: the host's own sheet when one is over the app (a
 *  camera, a payment — a dialog strut draws), else the app's frame. */
async function scopeOf(page: Page, frame: FrameLocator): Promise<Page | FrameLocator> {
  return (await page.locator('[role="dialog"]').filter({ visible: true }).count()) ? page : frame;
}

/** How long a tap waits for a control that is turned off to turn on. */
export const DISABLED_GRACE_MS = 1_000;

/** Is the control turned off, and still off after `ms`? */
export async function offFor(loc: Locator, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (!(await loc.isDisabled().catch(() => false))) return false;
    if (Date.now() >= deadline) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The visible match, the first when several. */
export function visible(loc: Locator): Locator {
  return loc.filter({ visible: true }).first();
}

/** An app's own back arrow: what a person taps at its top left (`back: app`). */
export const APP_BACK = 'button[aria-label="Back"], [aria-label="Back"], button:has-text("Back"), a:has-text("Back")';

/** Where a tap's words may be, best first: a button or link named so, a
 *  tab, then any element with them — inside `near`'s holder when it names
 *  one (a row, a card). Named EXACTLY so first, then whose name holds them:
 *  `tap: Post` is the Post button, never "New post" above it. */
export function tapCandidates(scope: Page | Frame | FrameLocator, q: { text?: string; selector?: string; near?: string; exact?: boolean }): Locator[] {
  let within: Page | Frame | FrameLocator | Locator = scope;
  if (q.near) {
    const holder = scope.locator("li, tr, article, section, [role=listitem], [role=row], div").filter({ hasText: q.near });
    within = q.text ? holder.filter({ hasText: q.text }).last() : holder.last();
  }
  if (q.selector) return [within.locator(q.selector)];
  const named = (exact: boolean) => [
    within.getByRole("button", { name: q.text, exact }),
    within.getByRole("link", { name: q.text, exact }),
    within.getByRole("tab", { name: q.text, exact }),
  ];
  if (q.exact) return [...named(true), within.getByText(q.text!, { exact: true })];
  return [...named(true), ...named(false), within.getByText(q.text!, { exact: true }), within.getByText(q.text!, { exact: false })];
}

/** A tap's target as a person names it: a selector, else its words —
 *  a button or link with them first, then any element — and `near`, the
 *  words of what it sits in (a row, a card). */
async function find(page: Page, frame: FrameLocator, t: TapTarget, wait: number): Promise<Locator> {
  const scope = await scopeOf(page, frame);
  const q = typeof t === "string" ? { text: t } : t;
  const candidates = tapCandidates(scope, q);
  const deadline = Date.now() + wait;
  for (;;) {
    for (const c of candidates) if (await visible(c).count()) return visible(c);
    if (q.selector) return visible(candidates[0]!);
    if (Date.now() >= deadline) throw new Error(`nothing to tap that says "${q.text}"${q.near ? ` near "${q.near}"` : ""}`);
    await page.waitForTimeout(150);
  }
}

/** The expectations that do not hold now. */
async function unmet(page: Page, frame: FrameLocator, e: Expectations): Promise<string[]> {
  const out: string[] = [];
  const scope = await scopeOf(page, frame);
  if (e.app !== undefined) {
    const app = appOf(page).app;
    if (app !== e.app) out.push(`the host shows ${e.app}, not ${app ?? "no app"}`);
  }
  for (const t of e.text ?? []) if (!(await visible(scope.getByText(t)).count())) out.push(`"${t}" on screen`);
  for (const t of e.no_text ?? []) if (await visible(scope.getByText(t)).count()) out.push(`no "${t}" on screen`);
  for (const s of e.selector ?? []) if (!(await visible(scope.locator(s)).count())) out.push(`an element ${s}`);
  if (e.debug) {
    const debug = await frame.locator(":root").evaluate((root) => {
      const w = root.ownerDocument.defaultView as { __debug?: unknown } | null;
      const v = typeof w?.__debug === "function" ? (w.__debug as () => unknown)() : w?.__debug;
      return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
    }).catch(() => undefined);
    for (const [path, want] of Object.entries(e.debug)) {
      if (!sameValue(atPath(debug, path), want)) out.push(`__debug.${path} = ${JSON.stringify(want)} (is ${JSON.stringify(atPath(debug, path)) ?? "nothing"})`);
    }
  }
  return out;
}

function mediaTypeOf(file: string): string {
  const ext = extname(file).toLowerCase();
  return ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
}
