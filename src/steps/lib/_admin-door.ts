/**
 * The ADMIN DOORS strut's own admin apps go through (specs/API.md §14.14):
 * `earnings/*` for `strut/earnings`, `staff/*` for the box's Workers app
 * (plans/human-steps.md §9.3), `selling/*` for `strut/selling`. Each door is
 * one request to its own routes, in process and in the viewer's own name
 * (createStrut's admin doors, auth.ts `inProcessRequest`), so what the app
 * does is what the route does, checked
 * and recorded the same way (a grant's `by`, a type's `changedBy`, a
 * withdrawal's actor).
 *
 * A door is never on the shared services bag: the app door hands it to the
 * bag of ONE call, a first-party page's shown to an ADMIN (src/apps/tools.ts
 * `adminServices`), or the staff door alone to an installed package's own
 * admin app shown to an admin (`packageAdminServices`: a package's Workers
 * app, src/apps/workers-app.ts). So these steps run for an admin's page in
 * front of an admin, and nowhere else — not a workflow, an agent's tool, a
 * model-written page, a package's own step or a member's.
 */
import { isFirstParty, type AppRef, type StepContext } from "../../core.js";

export interface DoorAnswer {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

export interface AdminDoor {
  /** One request to one of the door's routes. A `Uint8Array` body is sent
   *  as the raw bytes, anything else as JSON. */
  call(method: string, path: string, body?: unknown, actor?: string): Promise<DoorAnswer>;
}

/** Is this an admin's page shown to an admin — strut's own, or an installed
 *  package's own admin app (`AppRef.packageAdmin`)? Both marks are the app
 *  door's alone, never a request's. */
export const adminPage = (app: AppRef | undefined): boolean => app?.admin === true && (isFirstParty(app) || app.packageAdmin === true);

/** The door `key` on this call's bag, or why this call may not use it:
 *  only an admin's page (strut's own `page`, or for the staff door a
 *  package's own admin app) shown to an admin of this server. */
export function adminDoorOf(ctx: StepContext | undefined, type: string, key: string, page: string): AdminDoor {
  if (!adminPage(ctx?.app)) {
    throw new Error(`${type} is an admin's: only strut's own ${page} page, shown to an admin of this server, may call it (specs/API.md §14.14)`);
  }
  const door = (ctx?.services as Record<string, AdminDoor | undefined> | undefined)?.[key];
  if (!door) throw new Error(`${type}: strut's ${page.toLowerCase()} door is not on this call (the app door hands it to an admin's page alone: strut's own, or for the staff door a package's own admin app)`);
  return door;
}

/** A door that reaches the routes `reaches` matches and no other path: one
 *  request each, sent in process through `send` in the viewer's name
 *  (createStrut: `app.fetch(inProcessRequest(req, actor))`). A `Uint8Array`
 *  body goes as the raw bytes (a test's file), anything else as JSON. */
export function inProcessDoor(send: (req: Request, actor?: string) => Promise<Response>, reaches: RegExp, what: string): AdminDoor {
  return Object.freeze({
    call: async (method: string, path: string, body?: unknown, actor?: string) => {
      if (!reaches.test(path)) throw new Error(`the ${what} door reaches its own routes alone, not ${path}`);
      const raw = body instanceof Uint8Array;
      const req = new Request(`http://strut.invalid${path}`, {
        method,
        headers: { "content-type": raw ? "application/octet-stream" : "application/json", "x-strut-ui": "1" },
        ...(body === undefined ? {} : { body: raw ? new Uint8Array(body as Uint8Array) : JSON.stringify(body) }),
      });
      const res = await send(req, actor);
      return { ok: res.ok, status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    },
  });
}

/** What the `staff/payout*` door reaches: `/tasks/payouts…` (src/payments/payout-routes.ts). */
export const STAFF_ROUTES = /^\/tasks\/payouts(\/|\?|$)/;
/** What the `earnings/*` door reaches: `/earnings…`, `/remote/credit`, `/remote/purchases`. */
export const EARNINGS_ROUTES = /^\/(earnings|remote\/credit|remote\/purchases)(\/|\?|$)/;

/** What the `selling/*` door reaches (strut/selling): the public view's
 *  record (`/public-view`), what one workflow anyone may run reaches and
 *  costs (`/public-view/runnable`), what an app brings into view
 *  (`/public-view/needs`), and the workflows and apps to pick from
 *  (`/workflows` and `/apps`, the lists alone). */
export const SELLING_ROUTES = /^\/(public-view(\/(runnable|needs))?|workflows|apps)(\?|$)/;

/** A route's answer, or its refusal as an error (its `code` first). */
export function bodyOrThrow(a: DoorAnswer): Record<string, unknown> {
  if (a.ok) return a.body;
  const code = typeof a.body["code"] === "string" ? `${a.body["code"]}: ` : "";
  throw new Error(`${code}${String(a.body["error"] ?? `HTTP ${a.status}`).replace(/^[a-z_]+: /, "")}`);
}
