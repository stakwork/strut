/**
 * The test PACKAGE whose admin app is the box's Workers app
 * (src/apps/workers-app.ts): `acme/staff`, its app `acme/staff/workers`
 * granting the `staff/*` and `support/*` steps, with Support's tables
 * (`db/001-support.sql`) and the Sphinx daemon's `hosts:`. Strut ships no
 * Workers app since 2026-12, so a test of what one calls installs this.
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

/** The package's directory. */
export const WORKERS_PACKAGE_DIR = fileURLToPath(new URL("../apps/__fixtures__/workers-package/", import.meta.url));
/** Its app: the box's Workers app once installed. */
export const PACKAGE_WORKERS_APP = "acme/staff/workers";

/** Install the package through `POST /packages/install` as an admin
 *  (`headers` carry the deployment key, or nothing when none is set). */
export async function installWorkersPackage(request: (path: string, init: RequestInit) => Response | Promise<Response>, headers: Record<string, string> = {}): Promise<void> {
  const res = await request("/packages/install", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ ref: `file:${WORKERS_PACKAGE_DIR}` }),
  });
  assert.equal(res.status, 201, await res.clone().text());
}
