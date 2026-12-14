/**
 * The PAYOUT routes (plans/human-steps.md §8.2): workers' withdrawals and
 * the settings that let them happen with nobody's yes per payment. Full
 * scope only, reads included — the deployment key or an admin's session —
 * like the earnings: a peer's read, a member's session and a visitor are
 * refused. Nothing else reaches the settings — no step on the shared bag, no
 * proposal, no YAML.
 *
 * An admin's page reaches them through the `staff/payouts`,
 * `staff/save-payouts`, `staff/payout-read` and `staff/payout-resolve` steps
 * (src/steps/lib/staff/), which is why they answer under `/tasks/`.
 *
 * - `GET /tasks/payouts[?state=out|stale|paid|failed&worker=&before=&limit=]`
 *   → `{ settings, today: { day, paidMsat, outMsat, count, serverLeftMsat },
 *   payouts }`, newest first, each with `stale` (still out a day after it
 *   was sent: it waits for a person). With no ledger: the defaults and none
 * - `PUT /tasks/payouts/settings { on, minSats, workerDaySats, serverDaySats, inviteSats? }`
 *   → `{ settings }` with `changedBy` and `changedAt`: the whole row;
 *   `minSats` at least 1, each cap at least `minSats`; `inviteSats` (an
 *   invite's default starting sats) 1 to 100,000, 100 when left out
 * - `POST /tasks/payouts/:key/read` → `{ payout, state, msat, feeMsat, … }`:
 *   read it now through the payer it went out through
 * - `POST /tasks/payouts/:key/resolve { action: "paid" | "drop", feeMsat? }`
 *   → `{ payout, action }`: a person settles one by hand — `paid` with the
 *   fee they give (else 0), `drop` fails it and gives its reserve back
 */
import type { Context, Hono } from "hono";
import { PAYOUT_STATES, type PayoutState } from "./ledger.js";
import { PayoutError, type PayoutErrorCode, type Payouts } from "./payouts.js";
import { WithdrawError } from "./withdrawals.js";
import { entryView } from "./earnings-routes.js";

export interface PayoutRoutesDeps {
  isFull: (c: Context) => Promise<boolean>;
  /** Who saved the settings or settled a payout by hand. */
  actorOf: (c: Context) => Promise<string | undefined>;
  payouts: Pick<Payouts, "list" | "saveSettings" | "read" | "resolve">;
}

const PAYOUT_STATUS: Partial<Record<PayoutErrorCode, 400 | 404 | 409>> = { bad_request: 400, unknown_payout: 404 };
const PAYOUT_KEY = /^[0-9a-f]{64}$/;

/** A request the route refuses before it reaches the payouts. */
class BadRequest extends Error {
  readonly code = "bad_request";
  constructor(message: string) {
    super(`bad_request: ${message}`);
    this.name = "BadRequest";
  }
}

export function payoutRoutes(app: Hono<any>, deps: PayoutRoutesDeps): void {
  const answer = async (c: Context, fn: (p: PayoutRoutesDeps["payouts"]) => Promise<Record<string, unknown>>) => {
    if (!(await deps.isFull(c))) return c.json({ error: "forbidden: payouts are an admin's: the deployment key or an admin's session" }, 403);
    try {
      return c.json(await fn(deps.payouts));
    } catch (err) {
      if (err instanceof BadRequest) return c.json({ error: err.message, code: err.code }, 400);
      if (err instanceof PayoutError) return c.json({ error: err.message, code: err.code }, PAYOUT_STATUS[err.code] ?? 409);
      if (err instanceof WithdrawError) return c.json({ error: err.message, code: err.code, ...(err.walletCode ? { walletCode: err.walletCode } : {}) }, err.status);
      if (err instanceof RangeError) return c.json({ error: `bad_request: ${err.message}`, code: "bad_request" }, 400);
      throw err;
    }
  };
  const body = async (c: Context): Promise<Record<string, unknown>> => {
    const v = (await c.req.json().catch(() => undefined)) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new BadRequest("the body is a JSON object");
    return v as Record<string, unknown>;
  };
  const payoutKey = (c: Context) => {
    const key = c.req.param("key") ?? "";
    if (!PAYOUT_KEY.test(key)) throw new BadRequest("a payout's key is 64 lowercase hex characters");
    return key;
  };

  app.get("/tasks/payouts", (c) =>
    answer(c, async (p) => {
      const state = c.req.query("state") || undefined;
      if (state !== undefined && state !== "stale" && !PAYOUT_STATES.includes(state as PayoutState)) throw new BadRequest(`state is one of ${[...PAYOUT_STATES, "stale"].join(", ")}`);
      const num = (k: string) => {
        const v = c.req.query(k);
        if (v === undefined || v === "") return undefined;
        const n = Number(v);
        if (!Number.isSafeInteger(n) || n <= 0) throw new BadRequest(`${k} must be a whole number above 0`);
        return n;
      };
      const before = num("before");
      const limit = num("limit");
      const worker = c.req.query("worker") || undefined;
      return { ...(await p.list({ ...(state ? { state: state as PayoutState | "stale" } : {}), ...(worker ? { worker } : {}), ...(before ? { before } : {}), ...(limit ? { limit } : {}) })) };
    }),
  );

  app.put("/tasks/payouts/settings", (c) =>
    answer(c, async (p) => {
      const b = await body(c);
      const extra = Object.keys(b).filter((k) => !["on", "minSats", "workerDaySats", "serverDaySats", "inviteSats"].includes(k));
      if (extra.length) throw new BadRequest(`the settings are on, minSats, workerDaySats, serverDaySats and inviteSats; not ${extra.join(", ")}`);
      if (typeof b["on"] !== "boolean") throw new BadRequest("on is true or false");
      for (const k of ["minSats", "workerDaySats", "serverDaySats"]) if (typeof b[k] !== "number") throw new BadRequest(`${k} is a whole number of sats`);
      if (b["inviteSats"] !== undefined && typeof b["inviteSats"] !== "number") throw new BadRequest("inviteSats is a whole number of sats");
      const settings = await p.saveSettings(
        {
          on: b["on"],
          minSats: b["minSats"] as number,
          workerDaySats: b["workerDaySats"] as number,
          serverDaySats: b["serverDaySats"] as number,
          ...(b["inviteSats"] !== undefined ? { inviteSats: b["inviteSats"] as number } : {}),
        },
        await deps.actorOf(c),
      );
      return { settings };
    }),
  );

  app.post("/tasks/payouts/:key/read", (c) =>
    answer(c, async (p) => {
      const { payout, answer: a } = await p.read(payoutKey(c));
      const { entry, ...rest } = a;
      return { payout, ...rest, ...(entry ? { entry: entryView(entry) } : {}) };
    }),
  );

  app.post("/tasks/payouts/:key/resolve", (c) =>
    answer(c, async (p) => {
      const key = payoutKey(c);
      const b = await body(c);
      const action = b["action"];
      if (action !== "paid" && action !== "drop") throw new BadRequest('action is "paid" (it reached the worker: record it) or "drop" (it did not: give the reserve back)');
      if (b["feeMsat"] !== undefined && (action !== "paid" || typeof b["feeMsat"] !== "number")) throw new BadRequest("feeMsat is a number of msat, with action paid");
      return { ...(await p.resolve(key, { action, ...(b["feeMsat"] !== undefined ? { feeMsat: b["feeMsat"] as number } : {}) }, await deps.actorOf(c))) };
    }),
  );
}
