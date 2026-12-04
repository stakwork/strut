import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { ownerCall } from "./_shared.js";
import { ownerTypeInput } from "./_type.js";

/** `owner/save-type` (plans/task-owners.md): an owner's door. */
export default defineStep({
  type: "owner/save-type",
  effect: "write",
  worker: true,
  description: "Save one of the owner's task types whole: its name is `<owner>/<name>` (a bare name is prefixed). It is drawn by one of the server's shared worker apps, grades and compares answers by `equal`, and owner, starter, standing, round, onGroupSubmit and check are an admin's: a save keeps what the type has. A new paid type is invite-only (open: false); once a type exists its pay, who takes it (open) and asking more workers when answers disagree (a higher copies.max, or onDisagree: \"more\") are an admin's to change. Its tasks' pay is set aside from the owner's account. Answers { type }. Only an app page's own call, for its signed-in viewer, who must act for the owner.",
  input: ownerTypeInput,
  output: z.any(),
  async run(cfg, ctx: StepContext) {
    const { door, actor } = ownerCall("owner/save-type", ctx);
    const { owner, name, ...type } = cfg;
    return { type: await door.saveType(actor, owner, name, type) };
  },
});
