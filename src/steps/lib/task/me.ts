import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { defineStep, type StepContext } from "../../../core.js";
import { DEFAULT_PAYOUT_SETTINGS } from "../../../payments/ledger.js";
import { appsOf, workerCall } from "./_shared.js";

/** The longest `task/me` waits on a rate the server has not read yet. */
const RATE_WAIT_MS = 1_500;

/**
 * Who the worker is here (plans/human-steps.md §4.6, §5.1): their status
 * and the task types they hold that THIS app draws — the app's menu, each
 * with what an answer earns, whether they are QUALIFYING for it (§7.5:
 * served only tests until they qualify; a flag, never a score), whether it
 * is STANDING (§5.7) and how many of its tasks wait for them — the task in
 * their hand, and what
 * they are owed here (§8.1): held earnings, withdrawable ones, the total — and
 * whether they may withdraw (§8.2, `payout`): open or why not, the minimum,
 * their day's cap left, the most one withdrawal may ask now, and a payout on
 * its way. The first call of anyone the store
 * has not seen writes them as `new`, which staff see and grant task types to.
 */
export default defineStep({
  type: "task/me",
  effect: "read",
  worker: true,
  description:
    "A WORKER's page asks who its viewer is here (the kit's useWorker): { actor, status, types, holding?, balance } — status new | active | suspended | banned, the task types they hold that this app draws (each with payMsat, what an answer earns now; qualifying: true while every task they get of it is a test they qualify on; standing: true when there is work of it whenever they ask; keep: true when its task is kept open and saved to (task/save); payPer: file when payMsat is for each file of an answer; waiting: how many of its tasks wait that they could take), " +
    "holding { type, expires, lease }: the task in their hand now, which task/next hands back before any other (task/skip { lease, all: true } lets it go from a dashboard across apps), " +
    "and balance { heldMsat, withdrawableMsat, totalMsat, nextReleaseAt? }: what they are owed here, earnings in their hold and those past it, " +
    "and payout { on, why?, to?, minMsat, dayLeftMsat, maxMsat, out? }: whether they may withdraw now (why not: off | no_wallet | no_keysend | no_address — sign in with Peel — | not_here), the least and the most one withdrawal may ask, and a payout on its way (task/withdraw); to: \"lightning\" when their sign-in is a browser's own key, which has no Sphinx address: the page still calls task/withdraw { msat }, and its host asks them for a Lightning invoice or address. " +
    "xp { sats, level, fromSats, toSats? }: their XP, everything they ever earned here in whole sats (withdrawing never lowers it), and the level it reaches — starting at Level 1 (0 sats), Level 2 at 1k sats, 3 at 2.5k, 4 at 5k, then from 10k at Level 5 round steps (12k, 15k, 20k, 25k, 30k, 40k, 50k, 60k, 80k) and ten times as much every ten levels (1 BTC at Level 45), the last level, 119, at 21M BTC; fromSats where this level starts, toSats where the next does (absent at the top); absent with no ledger. " +
    "rate { perBtc, at, source }: the exchange rate this server trusts, units of each currency per bitcoin by ISO 4217 code (USD, EUR, GBP, …), for showing fiat beside sats — sats are what is paid; absent when no rate can be read. " +
    "With all: true, the types of EVERY app the viewer can open here (a visitor: the public view's apps), each naming its app, and the task in hand whichever app draws it — a dashboard across apps; task/next still hands out only the calling app's. " +
    "A first call writes the viewer as a new worker, for staff to grant task types to — or, with the token their invite link opened the app with (`invite`), gives them the app's invite-only task types. Only an app page's own call, as its viewer.",
  input: z.object({
    invite: z.string().min(1).max(2000).optional().describe("The token the worker's invite link opened this app with (its tool input's `invite`). The kit's useWorker sends it."),
    all: z.boolean().optional(),
  }),
  output: z.object({
    actor: z.string(),
    status: z.enum(["new", "active", "suspended", "banned"]),
    completedTasks: z.number(),
    types: z.array(
      z.object({
        name: z.string(),
        title: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
        app: z.string(),
        payMsat: z.number(),
        payUnit: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
        qualifying: z.boolean(),
        phase: z.enum(["practicing", "qualifying", "waiting", "qualified"]).optional(),
        practice: z.object({ done: z.number(), need: z.number(), available: z.number() }).optional(),
        qualify: z.object({ done: z.number(), need: z.number() }).optional(),
        intro: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
        description: z.union([z.string(), z.record(z.string(), z.string())]).optional(),
        icon: z.string().optional(),
        thumbnail: z.string().optional(),
        payOn: z.literal("ok").optional(),
        starter: z.literal(true).optional(),
        standing: z.boolean(),
        keep: z.literal(true).optional(),
        payPer: z.literal("file").optional(),
        waiting: z.number(),
      }),
    ),
    holding: z.object({ type: z.string(), expires: z.number(), lease: z.string() }).optional(),
    balance: z.object({ heldMsat: z.number(), withdrawableMsat: z.number(), totalMsat: z.number(), nextReleaseAt: z.number().optional() }),
    pendingMsat: z.number().optional(),
    payout: z.object({
      on: z.boolean(),
      why: z.enum(["off", "no_wallet", "no_keysend", "no_address", "not_here"]).optional(),
      to: z.enum(["lightning"]).optional(),
      minMsat: z.number(),
      dayLeftMsat: z.number(),
      maxMsat: z.number(),
      out: z.object({ key: z.string(), msat: z.number(), maxFeeMsat: z.number(), at: z.number(), stale: z.boolean() }).optional(),
    }),
    rate: z.object({ perBtc: z.record(z.string(), z.number()), at: z.string(), source: z.string() }).optional(),
    xp: z.object({ sats: z.number(), level: z.number(), fromSats: z.number(), toSats: z.number().optional() }).optional(),
  }),
  async run(cfg, ctx?: StepContext) {
    const call = workerCall("task/me", ctx);
    const { tasks, actor, address } = call;
    // An invite's token names the app its link opened: this one, also when the list spans apps.
    const invite = cfg.invite ? { invite: cfg.invite, ...(cfg.all ? { inviteApp: call.app } : {}) } : {};
    const [me, rate] = await Promise.all([
      tasks.me(actor, { ...(await appsOf(call, cfg.all)), ...(address ? { address } : {}), ...invite }),
      // No rate (the source down past its ten minutes, or slow) is no figure,
      // never an error and never a wait: sats are the truth.
      call.rate ? Promise.race([call.rate().catch(() => undefined), sleep(RATE_WAIT_MS, undefined, { ref: false })]) : undefined,
    ]);
    const otherApps = call.appMeta ? [...new Set(me.types.filter((t) => t.app !== call.app).map((t) => t.app))] : [];
    const metaByApp = new Map(
      await Promise.all(otherApps.map(async (name) => [name, await call.appMeta!(name).catch(() => undefined)] as const)),
    );
    // A host's own store may not count what waits: nothing, as far as it says.
    const types = me.types.map((t) => {
      const meta = t.app !== call.app ? metaByApp.get(t.app) : undefined;
      return {
        ...t,
        ...(meta?.description ? { description: meta.description } : {}),
        ...(meta?.icon ? { icon: meta.icon } : {}),
        ...(meta?.thumbnail ? { thumbnail: meta.thumbnail } : {}),
        standing: t.standing ?? false,
        waiting: t.waiting ?? 0,
      };
    });
    // A host's own store pays nobody: it says so, as strut's own would.
    return {
      ...me,
      completedTasks: me.completedTasks ?? 0,
      types,
      ...(rate ? { rate: { perBtc: { ...rate.perBtc, USD: rate.usdPerBtc }, at: rate.at, source: rate.source } } : {}),
      payout: me.payout ?? { on: false, why: "not_here" as const, minMsat: DEFAULT_PAYOUT_SETTINGS.minSats * 1000, dayLeftMsat: 0, maxMsat: 0 },
    };
  },
});
