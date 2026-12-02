/**
 * PRICES' HTTP door (src/payments/sales.ts): what this server asks for each
 * of its public packages, set by an admin (Selling's "Packages for sale").
 * FULL SCOPE only — the deployment key or an admin's session — reads
 * included. Anyone's side is `/public/buy` (src/public-routes.ts).
 *
 * - `GET /packages/prices`: `{ on, packages: [{ package, sats? }] }`, every
 *   public package, with its price when it has one; `on`, whether a wallet
 *   is set to be paid into.
 * - `PUT /packages/prices { package, sats }`: whole sats, or `null` to take
 *   it off sale; answers the same view. A package that is not public is 404.
 */

import type { Context, Hono } from "hono";
import { SaleError, type Sales } from "./sales.js";

export interface SalesRoutesDeps {
  isFull: (c: Context) => Promise<boolean>;
  sales: Pick<Sales, "prices" | "setPrice">;
}

export function salesRoutes(app: Hono, deps: SalesRoutesDeps): void {
  const refuse = async (c: Context) => ((await deps.isFull(c)) ? null : c.json({ error: "forbidden: prices are an admin's: the deployment key or an admin's session" }, 403));

  app.get("/packages/prices", async (c) => (await refuse(c)) ?? c.json(await deps.sales.prices()));

  app.put("/packages/prices", async (c) => {
    const refused = await refuse(c);
    if (refused) return refused;
    const body = await c.req.json<{ package?: unknown; sats?: unknown }>().catch(() => undefined);
    if (!body || typeof body !== "object" || typeof body.package !== "string" || !body.package || !("sats" in body)) {
      return c.json({ error: "the body is { package: publisher/name, sats: whole sats | null }" }, 400);
    }
    try {
      return c.json(await deps.sales.setPrice(body.package, body.sats === null ? null : (body.sats as number)));
    } catch (err) {
      if (err instanceof SaleError) return c.json({ error: err.message, code: err.code }, err.status);
      throw err;
    }
  });
}
