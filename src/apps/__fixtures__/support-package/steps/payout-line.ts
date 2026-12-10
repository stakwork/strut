import { createHash } from "node:crypto";
import { z, defineStep } from "strut";
import { deskDb, sphinxOf } from "./_db.js";

/** A paid payout's line to its worker, when the desk knows them: once per
 *  payout (the daemon sends one id once). */
export default defineStep({
  type: "acme/desk/payout-line",
  input: z.object({ key: z.string(), worker: z.string(), msat: z.coerce.number() }),
  output: z.any(),
  async run(cfg, ctx) {
    const db = await deskDb(ctx);
    const row = db.prepare("SELECT pubkey FROM dms WHERE substr(pubkey, 3) = ? LIMIT 1").get(cfg.worker.replace(/^secp:/, "")) as { pubkey: string } | undefined;
    if (!row) return { sent: false };
    const sats = Math.round(cfg.msat / 1000);
    const sent = await sphinxOf(ctx).send({ id: createHash("sha256").update(`payout ${cfg.key}`).digest("hex"), to: row.pubkey, text: `Paid you ${sats} sats` });
    return { sent: true, ...sent };
  },
});
