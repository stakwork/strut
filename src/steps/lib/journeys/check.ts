import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { resolveAppPath } from "../app/_shared.js";
import { checkFolder, dirFolder } from "../../../journeys/files.js";

/**
 * Whether a folder of WEB journeys reads (docs/apps.md "Web journeys"):
 * each journey file, `personas.yaml`, and the fixtures they name —
 * src/journeys/files.ts `checkFolder`, the rules `journeys/play` reads by.
 * Nothing is played.
 */
export default defineStep({
  type: "journeys/check",
  description:
    "CHECK a folder of web journeys without playing them: each `<name>.yaml` reads as a web journey (its verbs, a persona `personas.yaml` defines or `guest`, `{{ run }}` and `{{ env.NAME }}` the only values), `personas.yaml` reads (`{ <name>: { link?: { name?, path }, sign_in?: [steps] } }`), and every fixture a step uploads is a file in the folder. " +
    "Returns { ok, journeys (the names that read), errors (each with its file), warnings }.",
  input: z.object({
    dir: z.string().describe("The journeys folder, relative to the job's (or run's) directory."),
    job: z.string().optional().describe("Another job whose directory `dir` is relative to."),
  }),
  output: z.object({ ok: z.boolean(), journeys: z.array(z.string()), errors: z.array(z.string()), warnings: z.array(z.string()) }),
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    const dir = await resolveAppPath(ctx, cfg.dir, cfg.job);
    const { errors, warnings, journeys } = await checkFolder(dirFolder(dir), "web");
    if (!journeys.length && !errors.length) warnings.push("no journeys: each is a <name>.yaml file at the folder's top");
    return { ok: errors.length === 0, journeys, errors, warnings };
  },
});
