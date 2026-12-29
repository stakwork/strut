import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { defineStep, withMedia, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { browserOf, LOOK_VERBS, shotSinkOf } from "../browser/_shared.js";
import { SCREENSHOT_MAX_BYTES, screenshotPathProblem } from "../../../apps/manifest.js";
import { requireApps, resolveAppPath } from "./_shared.js";
import { isAdmin } from "../../../proposals.js";
import { pathInside } from "../../../links.js";

/**
 * Look at a published app the way a person opening it would: strut's own UI
 * hosting the version alone, in the run's browser, every request answered
 * by strut in this process as the run's person (BrowserService
 * `lookAtApp`). So the page's calls go through the real host and
 * `step_run`, under the app's grants, and what comes back is what the
 * person will see: the shot (shown to a model), the page's text, the
 * console and network errors, and the errors the app's own error boundary
 * reported while it was open. The page has that person's role: an admin's
 * only when the run says its person is one (`isAdmin`), else a member's, who
 * is shown no admin's app. An admin's rights only read there, and nothing a
 * person must click is done (src/apps/tools.ts `look`).
 *
 * With `path`, the app DIRECTORY you are working on, built and hosted as a
 * PREVIEW (`apps.preview`): no version is recorded, so the builder's
 * fix-and-look loop publishes once, at the end, instead of leaving a
 * version (or, on a held app, a draft) behind each round.
 *
 * With `input`, the app opens where a deep link carrying it takes a person
 * (`?app=…&input=…`); with `steps`, a person's clicks and typing then run
 * in the app's frame, through the verbs `browser/capture` runs. So a page
 * past the first one, or a tab of it, is looked at the way it is reached.
 * Keys reach the app's frame (a key verb focuses it), and `keydown` /
 * `keyup` hold one, as a game is played.
 *
 * What the page cannot say in its text — a canvas, a game's state — it
 * puts on `window.__debug` (a JSON value, or a function returning one),
 * the one debug convention every app shares: the look returns it as
 * `debug`, and `{ do: "debug" }` reads it mid-list into `debugReads`.
 *
 * With `path` and `saveAs`, the shot is also written into the app
 * directory at `saveAs` (a `.png` inside it), for app.yaml's `screenshots`
 * — what the package store shows. A look that drew nothing, could not host
 * the app or stopped on a step saves nothing and says why.
 *
 * Under `app/*`, so the builders, which hold that grant, have it with no
 * browser grant of their own. The chat builder's tools run under no run:
 * the look then takes a browser session and an artifact directory of its
 * own, let go when it is done.
 */
export default defineStep({
  type: "app/look",
  description:
    "Look at an app as a person opening it sees it: you see the screenshot and get its text and errors. " +
    "With `path`, the app directory is built and looked at unpublished: look, fix and look again, then app/publish once. " +
    "`steps` act as a person first, e.g. { do: \"click\", selector: \"text=Agents\" }; hold a key with keydown, wait, keyup. " +
    "For state not in the text (a canvas, a game), the page sets `window.__debug`: returned as `debug`, and a { do: \"debug\" } step reads it mid-list. " +
    "The page's calls are real: its writes happen.",
  input: z.object({
    name: z.string().describe("The app's name."),
    version: z.string().optional().describe("A published version; the active one when omitted. Not with `path`."),
    path: z.string().optional().describe("An unpublished app directory, relative to the job's directory."),
    job: z.string().optional().describe("With `path`: another job whose directory it is in."),
    input: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe("A deep link's input to open the app at, e.g. { view: \"/runs\" }."),
    steps: z
      .array(z.looseObject({ do: z.enum(LOOK_VERBS) }))
      .optional()
      .describe("A person's actions before the shot, in order: `do` plus that browser step's input, a target by `selector`."),
    wait: z.number().int().min(0).max(30_000).optional().describe("Extra ms before the shot."),
    fullPage: z.boolean().optional().describe("The whole scrollable page."),
    viewport: z
      .object({ width: z.number().int().positive(), height: z.number().int().positive() })
      .optional()
      .describe("CSS pixels; default 1280×800, a phone 390×844."),
    saveAs: z
      .string()
      .optional()
      .describe("With `path`: also save the shot at this .png path in the app directory, for app.yaml's `screenshots`."),
  })
    .refine((q) => !(q.path && q.version), { message: "app/look takes `path` (a directory, unpublished) or `version` (a published one), not both" })
    .refine((q) => !q.saveAs || q.path, { message: "`saveAs` writes into the app directory you are working on: it needs `path`" })
    .refine((q) => !q.saveAs || !saveAsProblem(q.saveAs), { message: "`saveAs` is a .png path inside the app directory, relative, with no . or .. (\"screenshots/home.png\")" }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const apps = requireApps(ctx.services);
    // The role of the person the run is for: an admin's on a clear yes alone.
    const admin = (await isAdmin(ctx)) === true;
    let app: { name: string; version: string };
    let dir: string | undefined;
    if (cfg.path) {
      dir = await resolveAppPath(ctx, cfg.path, cfg.job);
      const preview = await apps.preview(dir, cfg.name, { surface: "ai" });
      if (!preview.ok) return preview;
      app = preview;
    } else {
      const found = await apps.get(cfg.name, cfg.version);
      if (!found) throw new Error(cfg.version ? `App "${cfg.name}" has no version ${cfg.version}` : `App "${cfg.name}" not found`);
      if (found.manifest.admin && !admin) throw new Error(`App "${cfg.name}" is an admin's: only a run an admin of this server asked for may look at it`);
      app = found;
    }
    const browser = browserOf(ctx);
    // No run (the chat builder's tools): a browser session and a shot
    // directory of the look's own, under an id like a run's.
    const runId = ctx.runId || `look-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const since = new Date().toISOString();
    try {
      const { small, ...looked } = await browser.lookAtApp(
        runId,
        {
          name: app.name,
          version: app.version,
          ...(ctx.principal ?? ctx.actor ? { actor: ctx.principal ?? ctx.actor } : {}),
          ...(admin ? { admin } : {}),
          ...(ctx.trial?.cut ? { replay: true } : {}),
          ...(cfg.input ? { link: Object.fromEntries(Object.entries(cfg.input).map(([k, v]) => [k, String(v)])) } : {}),
          ...(cfg.steps?.length ? { steps: cfg.steps } : {}),
          ...(cfg.wait !== undefined ? { wait: cfg.wait } : {}),
          ...(cfg.fullPage ? { fullPage: true } : {}),
          ...(cfg.viewport ? { viewport: cfg.viewport } : {}),
        },
        shotSinkOf({ ...ctx, runId }),
      );
      // What the app's error boundary reported while the look had it open.
      const reported = await apps.errorsOf(app.name);
      const appErrors = reported
        .filter((e) => e.version === app.version && e.at >= since)
        .map((e) => ({ message: e.message, ...(e.stack ? { stack: e.stack } : {}), ...(e.componentStack ? { componentStack: e.componentStack } : {}) }));
      const out: Record<string, unknown> = { name: app.name, version: app.version, ...looked, appErrors };
      if (cfg.saveAs && dir) Object.assign(out, await saveShot(pathInside(looked.dir, looked.path), dir, cfg.saveAs, looked));
      return withMedia(out, [{ mediaType: "image/png", data: small, filename: looked.path }]);
    } finally {
      if (!ctx.runId) await browser.dispose(runId);
    }
  },
});

/** Why `saveAs` is not a screenshot path in the app, or nothing. */
function saveAsProblem(file: string): string | undefined {
  return screenshotPathProblem(file) ?? (/\.png$/i.test(file) ? undefined : "the shot is a PNG");
}

/** Why a look's shot is not worth keeping as a screenshot, or nothing. */
export function shotProblem(looked: { rendered: boolean; hostError?: string; stopped?: { message: string } }): string | undefined {
  return looked.hostError
    ? `the host could not show the app (${looked.hostError})`
    : looked.stopped
      ? `the look stopped on a step (${looked.stopped.message})`
      : !looked.rendered
        ? "the page drew nothing"
        : undefined;
}

/** The shot into the app directory, unless the look shows nothing worth keeping. */
export async function saveShot(
  from: string,
  dir: string,
  saveAs: string,
  looked: { rendered: boolean; hostError?: string; stopped?: { message: string } },
): Promise<{ saved: string; warning?: string } | { saveError: string }> {
  const why = shotProblem(looked);
  if (why) return { saveError: `not saved: ${why}` };
  // At its real path, never through a link out of the app (src/links.ts).
  let to: string;
  try {
    to = pathInside(dir, saveAs);
  } catch (err) {
    return { saveError: `not saved: ${err instanceof Error ? err.message : String(err)}` };
  }
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
  const size = (await stat(to)).size;
  return size > SCREENSHOT_MAX_BYTES
    ? { saved: saveAs, warning: `${(size / 1e6).toFixed(1)} MB: a screenshot app.yaml lists is at most ${SCREENSHOT_MAX_BYTES / 1024 / 1024} MB — look again without fullPage, or at a smaller viewport` }
    : { saved: saveAs };
}
