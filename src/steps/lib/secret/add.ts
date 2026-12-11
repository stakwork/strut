import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { secretCall } from "./_shared.js";

/**
 * A secret a PERSON types into strut's own app (plans/member-rights.md
 * "Adding a secret"): the builder's reply names one it needs (`ask.secret`),
 * Jamie shows a password box under the question, and saving it runs this
 * step through `step_run`. It FILLS A BLANK — a name with no value in the
 * deployment's store or its environment — and never overwrites one, so a
 * member cannot replace the team's model or GitHub key with their own; it
 * never lists, reads, changes or deletes a secret. It answers with the name
 * alone.
 *
 * A PACKAGE's own app (`ctx.app.package`) shown to an ADMIN may call it too, for
 * its package's names alone: the `name` it gives is stored as
 * `<publisher>__<package>__<NAME>` (`packageSecretName`, derived here from the
 * app's version, never from the request), and there a call REPLACES the value
 * (rotation). Workflows of the package read that full name
 * (`secretsEnv`, `secrets.get`).
 *
 * It runs only as a FIRST-PARTY page's own call (or the package app's above) (a one-step run, for its
 * viewer): never from a model-written page, never as an agent's tool — a
 * model never sees a value. `value` is `redact`ed from the run's events, so
 * no log, sink or kept run holds it.
 */
export default defineStep({
  type: "secret/add",
  effect: "write",
  redact: ["value"],
  description:
    "Store a secret a person typed into strut's own app, under a name this server has no value for (in its secret store or its environment) — never one it has. " +
    "Runs only as strut's own app's call, or a package's own app shown to an admin (stored under the package's prefix, replacing any value) — never an agent's tool. Returns the stored name alone.",
  input: z.object({
    name: z.string().min(1).describe("The secret's NAME, as a step reads it (secrets.get(\"NAME\")): letters, digits and _."),
    value: z.string().min(1).describe("What the person typed. Never logged, never returned."),
  }),
  output: z.object({ name: z.string() }),
  async run(cfg, ctx: StepContext) {
    const call = secretCall("secret/add", ctx, cfg.name);
    // A package's own secret (`<pkg>__NAME`) is the package's to rotate: an
    // admin's call replaces it. A first-party page only fills a blank.
    if (call.pkg) return call.blanks.put(call.name, cfg.value);
    return call.blanks.fill(call.name, cfg.value);
  },
});
