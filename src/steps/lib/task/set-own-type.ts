import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import { ownTypeInput, typeCard } from "../../../tasks/set-type.js";

/**
 * A CUSTOMER makes or changes a task type of their own (plans/task-owners.md):
 * a member whose account an admin opened. Its tasks are paid from that
 * account, and only the customer's own runs ask it. `task/set-type`'s twin
 * without an admin: the call is a proposal the CUSTOMER accepts on the same
 * card, and the door behind it (`ctx.services.taskTypes.saveOwn`,
 * src/tasks/set-type.ts) checks the accepted record on disk — this step, this
 * name and input, the customer who asked — so a forged `ctx.proposal` opens
 * nothing. What an admin alone sets (who owns a type, a starter, a standing
 * or round workflow, a group's workflow, a check, a step grader) is not in
 * its input; pay and copies change only while none of the type's tasks are
 * out, since their pay was set aside at the old one.
 */
export default defineStep({
  type: "task/set-own-type",
  effect: "write",
  description:
    "Make or change a TASK TYPE of the person's own, when they are a CUSTOMER here (a member whose account an admin opened): its tasks are paid from their account, only their own workflows send them, and only they see it. " +
    "The call becomes a proposal the person accepts on a card that shows the type and its pay; strut saves it when they accept. The fields are task/set-type's, without an admin's (owner, starter, standing, round, onGroupSubmit, check), and tests and copies grade and compare by equal. " +
    "Read task/types first (a customer sees their own types alone): their existing name is CHANGED, the fields left out kept; a name already taken is refused, so pick another. Pay and copies change only while none of the type's tasks are out. " +
    "Refused (not_a_customer:) when the person is not a customer: an admin makes the house's types with task/set-type.",
  input: ownTypeInput,
  output: z.any(),
  async describe(cfg, ctx: StepContext<StrutCapabilities>) {
    // The run's own view (runner.ts `bindPrincipal`): the customer's types alone.
    const cap = ctx.services?.taskTypes;
    const existing = cap ? (await cap.list().catch(() => [])).find((t) => t.name === cfg.name) : undefined;
    const [appProblem, usdPerBtc] = cap ? await Promise.all([cfg.app ? cap.appProblem(cfg.app).catch(() => undefined) : undefined, cap.usdPerBtc().catch(() => undefined)]) : [];
    const card = typeCard(cfg, { ...(existing ? { existing } : {}), ...(appProblem ? { appProblem } : {}), ...(usdPerBtc ? { usdPerBtc } : {}) });
    const paidBy = { label: "Paid by", value: "Your account: each task's pay is set aside from it when the task is sent out, and a task it cannot cover is not sent." };
    return { ...card, fields: [paidBy, ...(card.fields ?? [])] };
  },
  async run(cfg, ctx: StepContext<StrutCapabilities>) {
    if (!ctx.proposal) {
      throw new Error(
        "task/set-own-type runs only as a proposal the customer accepted: a task type decides what workers are paid from their account, and they decide that, never a tool call. " +
          "Ask for it as a tool call the person approves (the agent's approve: list names it); a workflow step, meta/run-step or a subflow cannot reach it.",
      );
    }
    const door = ctx.services?.taskTypes;
    if (!door) throw new Error("task/set-own-type needs strut's task types door (ctx.services.taskTypes); the standard strut server provides it.");
    const { name, ...change } = cfg;
    return { type: await door.saveOwn(name, change, { proposal: ctx.proposal.id }) };
  },
});
