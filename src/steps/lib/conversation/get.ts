import { z } from "zod";
import { defineStep, isFirstParty, type StepContext } from "../../../core.js";
import { CONVERSATION_TURNS_MAX, CONVERSATION_WAIT_MAX_MS } from "../../../conversations.js";
import { appSessionId, appSessionPrefix } from "../../../session-store.js";
import { readAbout } from "../about/_shared.js";
import { EVERYONE_DESCRIPTION, requireConversations } from "./_shared.js";

export default defineStep({
  type: "conversation/get",
  effect: "read",
  description:
    "One conversation's TURNS, newest first: each the person's words (`prompt`) or a wake (`wake`: the job run it woke on), the reply (`text`, `ask`, `artifacts`), " +
    "its `status` (a live state while in flight), the proposals it made and the jobs it started. `next` pages back (pass it as `before`). " +
    `\`wait\` holds the call up to that many ms (at most ${CONVERSATION_WAIT_MAX_MS}) until the conversation changes past \`since\` (the \`rev\` you have) — a turn lands or settles. ` +
    "`everyone`: an admin reads anyone's, as it is (never made theirs, never unread, every proposal in it shown). " +
    "`scope: \"app\"`: a package app reads a live thread created by its own orchestrator runs for the viewer (`app/<app>/<viewer>/…`), never the viewer's first-party Jamie conversations or another app's. " +
    "`about`: the graph nodes it is linked to, each { node, type, name, status?, why?, by, at, open } — `open` opens it in the app that shows it.",
  input: z.object({
    session: z.string().describe("The conversation's id (its session)."),
    limit: z.number().int().positive().max(CONVERSATION_TURNS_MAX).optional().describe(`Turns, at most ${CONVERSATION_TURNS_MAX} (default 20).`),
    before: z.number().int().nonnegative().optional().describe("Turns before this turn number (`next`)."),
    wait: z.number().int().nonnegative().max(CONVERSATION_WAIT_MAX_MS).optional().describe("Hold up to this many ms until it changes."),
    since: z.number().int().nonnegative().optional().describe("The `rev` you have; default the current one."),
    everyone: z.boolean().optional().describe(EVERYONE_DESCRIPTION),
    scope: z.enum(["app"]).optional().describe("Set to \"app\" from an embedded package app to read its own viewer-scoped orchestrator thread."),
  }),
  output: z.any(),
  async run({ everyone, scope, ...q }, ctx: StepContext) {
    const appPrefix = ctx.app && !isFirstParty(ctx.app) && ctx.actor ? appSessionPrefix(ctx.app.name, ctx.actor) : undefined;
    const getAppScoped = !!appPrefix && !everyone && (scope === "app" || q.session.startsWith(appPrefix));
    const { conversations, viewer } = requireConversations(ctx, { type: "conversation/get", everyone: !!everyone, getAppScoped });
    const session = viewer.app ? appSessionId(q.session, viewer.app, ctx.actor) : q.session;
    const view = await conversations.get({ ...q, session }, viewer);
    if (!view) throw new Error(`No conversation "${q.session}" (or not yours to read)`);
    const about = await readAbout(ctx, view.about);
    const { about: _links, ...rest } = view;
    return { ...rest, ...(about.length ? { about } : {}) };
  },
});
