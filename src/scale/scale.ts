/**
 * `ctx.services.scale` (plans/scale-tests.md item 6): what `app/scale`
 * and `app/scale-wall` call, built by createStrut over its browser and its
 * data folder (`createScale`). A run's walls are this process's, in memory
 * (./live.ts).
 */
import type { StepContext } from "../core.js";
import type { StrutCapabilities } from "../capabilities.js";
import type { BrowserService } from "../browser/service.js";
import type { PeersCapability } from "../peers.js";
import { phoneBrowser, type PhoneBrowser } from "./phone.js";
import { createWalls, type WallAnswer } from "./live.js";
import { runScale, WALL_TITLE, type ScaleDeps, type ScaleEstimate, type ScaleInput, type ScaleResult, type ScaleWall } from "./run.js";
import type { JobsCapability } from "../jobs.js";

/** The page a scale run is watched on: a seeded app (src/apps/scale/). */
export const SCALE_APP = "strut/scale";

export interface ScaleCapability {
  /** A scale run, or with `estimate` what it would run (nothing started). */
  run(input: ScaleInput, step: StepContext<unknown>): Promise<ScaleResult | ScaleEstimate>;
  /** A run's wall as it stands (`app/scale-wall`). */
  wall(q: { run: string; seen?: number[]; since?: number; wait?: number; viewer?: string; focus?: number }): Promise<WallAnswer>;
}

export function createScale(o: {
  /** strut's own browser, which the phones play in; none: copies only. */
  browser: () => BrowserService | undefined;
  dataDir: string;
  /** Tests: a stand-in for the browser, and shorter clocks. */
  phones?: () => PhoneBrowser | undefined;
  timing?: ScaleDeps["timing"];
}): ScaleCapability {
  const walls = createWalls();
  return {
    async run(input, step) {
      const ctx = step as StepContext<StrutCapabilities>;
      const services = ctx.services as StrutCapabilities & { peers?: PeersCapability };
      if (!services?.peers) throw new Error("app/scale reaches the box under test through a peer link (ctx.services.peers): there are none here");
      if (!services.http) throw new Error("app/scale needs ctx.services.http");
      const jobs = (services as { jobs?: JobsCapability }).jobs;
      const browser = o.browser();
      const phones = o.phones ? o.phones() : browser && !browser.cdp ? phoneBrowser(browser) : undefined;
      return runScale(input, {
        peers: services.peers,
        http: services.http,
        ...(phones ? { phones } : {}),
        walls,
        run: ctx.runId || `scale-${Date.now()}`,
        dataDir: o.dataDir,
        wallApp: SCALE_APP,
        log: (line) => console.log(line),
        // The wall on the run's job's card while it runs (`job.update`, kind
        // "app"); its `artifacts` keep it there once it has ended.
        ...(ctx.job && jobs?.notify
          ? { onWall: (w: ScaleWall) => jobs.notify!(ctx.job!, { kind: "app", ...(ctx.runId ? { runId: ctx.runId } : {}), id: `scale:${w.input.run}`, title: WALL_TITLE, state: "live", detail: { app: w.app, input: w.input } }) }
          : {}),
        ...(ctx.control ? { cancelled: () => ctx.control!.state === "cancelling", checkpoint: () => ctx.control!.checkpoint() } : {}),
        ...(o.timing ? { timing: o.timing } : {}),
      });
    },
    wall: (q) => walls.read(q.run, q),
  };
}
