import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { ScaleCapability } from "../../../scale/scale.js";
import { SCALE_COPIES_MAX, SCALE_JOURNEYS_MAX } from "../../../scale/live.js";

/**
 * A SCALE RUN (plans/scale-tests.md item 6): many test people on a box at
 * once, before it goes live — each journey's phone live on the wall
 * (`strut/scale`), its copies replayed behind it, the box's pulse every
 * second — and the walls it hit. What the `scale` workflow runs.
 */
export default defineStep({
  type: "app/scale",
  effect: "write",
  description:
    "SCALE RUN: hammer a box before it goes live — reached through `peer`, an admin's own peer link — with many test people at once, and find its walls. " +
    `Each of \`journeys\` (at most ${SCALE_JOURNEYS_MAX}) is a tile: a phone playing the journey on the box again and again at phone size, and up to ${SCALE_COPIES_MAX} \`copies\` replaying its recorded calls behind it, each play as new test people (visitors the box never pays, cleared after), the copies started across \`ramp\` seconds, the full load held \`hold\` seconds. ` +
    "The box's pulse is read every second; the run stops early once `goal` ({ p95Ms, errors }) is clearly broken. The test is deleted at the end (its people cleared) unless `keep`. " +
    "`estimate: true` starts nothing and answers what would run: the journeys, the people, and the apps' model cost from each journey's last play — say it and ask before a real run. " +
    "A journey of an app not in the box's public view, or played as a member (admin, reviewer), is refused up front. " +
    "Returns { held, stopped?, peak, journeys: [{ app, journey, people, plays, p50, p95, errors: { <kind>: n } }], walls: [{ t, kind, what, people, pulse, slowest }], pulse: [per second], cost, test, wall } — `wall` is the live page, `{ kind: \"app\", app: \"strut/scale\", input: { run } }`, to hand on.",
  input: z.object({
    peer: z.string().min(1).describe("The peer link to the box under test: an admin's own."),
    journeys: z
      .array(
        z.object({
          app: z.string().min(1),
          journey: z.string().min(1).describe("The journey's name: journeys/<journey>.yaml in the app."),
          copies: z.number().int().min(0).max(SCALE_COPIES_MAX).describe(`Replays behind the phone, at most ${SCALE_COPIES_MAX}.`),
        }),
      )
      .min(1)
      .max(SCALE_JOURNEYS_MAX),
    ramp: z.number().min(0).describe("Seconds the copies' starts are spread over."),
    hold: z.number().positive().describe("Seconds the full load holds after the ramp."),
    goal: z.object({ p95Ms: z.number().positive(), errors: z.number().int().min(0) }).optional().describe("Stop early once clearly broken: p95 over p95Ms, or more errors than this."),
    keep: z.boolean().default(false).describe("Keep the test and its people after the run."),
    estimate: z.boolean().default(false).describe("Say what would run; start nothing."),
  }),
  output: z.any(),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const scale = (ctx.services as { scale?: ScaleCapability }).scale;
    if (!scale) throw new Error("app/scale needs the scale capability (ctx.services.scale), which createStrut builds");
    return scale.run(
      {
        peer: cfg.peer,
        journeys: cfg.journeys,
        ramp: cfg.ramp,
        hold: cfg.hold,
        ...(cfg.goal ? { goal: cfg.goal } : {}),
        keep: cfg.keep,
        estimate: cfg.estimate,
      },
      ctx,
    );
  },
});
