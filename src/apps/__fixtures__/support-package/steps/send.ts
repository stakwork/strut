import { z, defineStep } from "strut";
import { deskDb, sphinxOf } from "./_db.js";

/** A message from Support, kept once the daemon answers. */
export default defineStep({
  type: "acme/desk/send",
  input: z.object({ to: z.string(), text: z.string(), id: z.string().optional() }),
  output: z.any(),
  async run(cfg, ctx) {
    const sphinx = sphinxOf(ctx);
    const db = await deskDb(ctx);
    const sent = await sphinx.send({ id: cfg.id ?? crypto.randomUUID(), to: cfg.to, text: cfg.text });
    db.prepare("INSERT OR IGNORE INTO dms (pubkey, id, from_me, kind, text, at) VALUES (?, ?, 1, 'message', ?, ?)").run(cfg.to, sent.id ?? null, cfg.text, Date.now());
    return sent;
  },
});
