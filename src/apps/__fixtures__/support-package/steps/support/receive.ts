import { z, defineStep } from "strut";
import { deskDb } from "../_db.js";

/** The daemon's push, by the name it always calls: each DM record kept; a
 *  new contact's welcome goes in a run for the desk's app. */
export default defineStep({
  type: "acme/desk/support/receive",
  input: z.object({ records: z.array(z.record(z.string(), z.any())).min(1) }),
  output: z.any(),
  async run(cfg, ctx) {
    const db = await deskDb(ctx);
    let kept = 0;
    for (const r of cfg.records) {
      kept += Number(db.prepare("INSERT OR IGNORE INTO dms (pubkey, id, from_me, kind, text, at) VALUES (?, ?, ?, ?, ?, ?)").run(r.peer.pubkey, r.id, r.fromMe ? 1 : 0, r.kind, r.text ?? null, Date.now()).changes);
      if (r.kind === "contact" && !r.fromMe) {
        await (ctx.services as any).runs.launch({ workflow: "acme/desk/welcome", input: { pubkey: r.peer.pubkey }, key: `welcome-${r.peer.pubkey}` });
      }
    }
    return { kept, sphinx: !!(ctx.services as Record<string, unknown>)["sphinx"] };
  },
});
