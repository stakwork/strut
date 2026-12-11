import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { secretCall } from "./_shared.js";

/** Whether a secret is set, never its value: for a package's app shown to an
 *  admin, its own package's name (`secret/add`'s `name`, stored under the
 *  prefix); for a first-party page, any plain name. */
export default defineStep({
  type: "secret/status",
  effect: "read",
  description: "Whether a secret is stored on this server and when it last changed — never its value. A package's app, shown to an admin, names its own secrets as secret/add does.",
  input: z.object({ name: z.string().min(1).describe("The secret's NAME, as secret/add takes it.") }),
  output: z.object({ name: z.string(), set: z.boolean(), updatedAt: z.string().optional() }),
  async run(cfg, ctx: StepContext) {
    if (ctx.app?.admin !== true) throw new Error("secret/status is an admin's: it answers a page shown to an admin of this server");
    const call = secretCall("secret/status", ctx, cfg.name);
    return call.blanks.status(call.name);
  },
});
