import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { CONVERSATION_LIST_MAX } from "../../../conversations.js";
import { APP_SCOPE_DESCRIPTION, EVERYONE_DESCRIPTION, adminPageCall, requireConversations } from "./_shared.js";

export default defineStep({
  type: "conversation/list",
  effect: "read",
  description:
    "The person's conversations with the assistant, newest first: the ones they took a turn in, the ones under their own id, and the shared ones they opened. " +
    "Each row: id (the session), title, updatedAt, turns, the last turn's status, unread, running, shared, archived, startedBy, and — for one a package started — about (the node's ref_id) and from (the package). `next` pages on (pass it as `before`). " +
    "`viewer` is the actor the list is for: a new conversation of theirs is `<viewer>/<id>`. `admin: true` when strut's own page is shown to an admin, who may ask for `everyone`: " +
    "every conversation on this strut, whoever's, archived or not, `q` matching its title, who started it or its host. " +
    "`solo: true` when this strut is one person's (STRUT_SOLO): there is nobody to share a conversation with, nor anyone else's to read. " +
    "`about` (a node's ref_id) lists only the chats linked to that node (conversation/start's, about/link's), archived or not; a row's `about` is the nodes it is linked to. " +
    "Any page granted this step may list its viewer's own chats (never `everyone`), or with `scope: \"app\"` the ones it holds with them itself: those are listed nowhere else.",
  input: z.object({
    q: z.string().optional().describe("Every word in the title (with `everyone`: in the title, who started it or its host)."),
    archived: z.boolean().optional().describe("The archived ones alone (default: the rest). The person's own: ignored with `everyone`."),
    limit: z.number().int().positive().max(CONVERSATION_LIST_MAX).optional().describe(`Rows, at most ${CONVERSATION_LIST_MAX} (default 50).`),
    before: z.string().optional().describe("The `next` of the page before."),
    everyone: z.boolean().optional().describe(EVERYONE_DESCRIPTION),
    about: z.string().min(1).optional().describe("A graph node's ref_id: only the chats linked to it, archived or not, newest first."),
    scope: z.enum(["app"]).optional().describe(APP_SCOPE_DESCRIPTION),
  }),
  output: z.any(),
  async run({ everyone, scope, ...q }, ctx: StepContext) {
    const { conversations, viewer } = requireConversations(ctx, { type: "conversation/list", everyone: !!everyone, list: true, ...(scope ? { scope } : {}) });
    // Who the list is for: the namespace a page mints a new conversation in
    // (`<viewer>/…`), which only the server knows; whether the page may
    // show its admin everyone's; and whether this strut is one person's.
    const out = await conversations.list(q, viewer);
    const solo = (ctx.services as { solo?: boolean } | undefined)?.solo === true;
    return { ...out, ...(viewer.actor ? { viewer: viewer.actor } : {}), ...(adminPageCall(ctx) ? { admin: true } : {}), ...(solo ? { solo: true } : {}) };
  },
});
