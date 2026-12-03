/**
 * A LIGHTNING ADDRESS, asked for an invoice (plans/browser-workers.md): one
 * more way a worker with no Sphinx address says where a withdrawal goes.
 * `name@domain` (LUD-16) is `https://<domain>/.well-known/lnurlp/<name>`,
 * which answers a pay request (LUD-06): a `callback`, the least and most it
 * takes, and `metadata`. The callback, asked for an amount, answers an
 * invoice.
 *
 * The address's server is a stranger's, and what it answers is checked
 * before anything is paid:
 *
 * - every request goes through the http it is handed — createStrut's is
 *   `guardedHttp`, which fetches no private, loopback or link-local address;
 * - the invoice must ask for exactly the amount, so what the worker
 *   confirmed is what is paid;
 * - the invoice must carry the hash of the metadata the address gave
 *   (LUD-06), so it is that pay request's and not another's.
 *
 * Which payee the invoice names is the address's server's to say: that is
 * what a Lightning address is.
 *
 * Browser-safe (WebCrypto, no node import): the host page's withdraw sheet
 * reads an address with `parseLightningAddress` too.
 */

import type { HttpCapability } from "../capabilities.js";
import { Bolt11Error, decodeBolt11 } from "./bolt11.js";

/** How long one request to an address's server may take. */
export const LIGHTNING_ADDRESS_TIMEOUT_MS = 10_000;

/** Why an address gave no invoice: a sentence the worker reads. */
export class LightningAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LightningAddressError";
  }
}

const ADDRESS = /^([a-z0-9._+-]{1,64})@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/;

/** A Lightning address as its parts, lowercased, or undefined when the text
 *  is not one (LUD-16: `a-z0-9-_.` before the `@`, and `+` for a tag). */
export function parseLightningAddress(raw: unknown): { name: string; domain: string; address: string } | undefined {
  if (typeof raw !== "string") return undefined;
  const m = ADDRESS.exec(raw.trim().toLowerCase().replace(/^lightning:/, ""));
  return m ? { name: m[1]!, domain: m[2]!, address: `${m[1]}@${m[2]}` } : undefined;
}

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** An LNURL answer's body, or a throw with the server's own reason
 *  (`{ status: "ERROR", reason }`) or what was wrong with it. */
function answerOf(res: { ok: boolean; status: number; body: unknown }, domain: string): Record<string, unknown> {
  const body = record(res.body);
  if (body?.["status"] === "ERROR") {
    throw new LightningAddressError(`${domain} refused: ${typeof body["reason"] === "string" && body["reason"] ? body["reason"].slice(0, 200) : "no reason given"}`);
  }
  if (!res.ok) throw new LightningAddressError(`${domain} answered ${res.status}`);
  if (!body) throw new LightningAddressError(`${domain} did not answer as a Lightning address does`);
  return body;
}

/** The invoice `address` gives for `msat`, checked. Throws a
 *  `LightningAddressError` for anything else. */
export async function invoiceFromLightningAddress(http: HttpCapability, address: string, msat: number): Promise<{ invoice: string; address: string }> {
  const a = parseLightningAddress(address);
  if (!a) throw new LightningAddressError("that is not a Lightning address: one looks like name@wallet.com");
  if (!Number.isSafeInteger(msat) || msat <= 0) throw new LightningAddressError("the amount is a whole number of msat above 0");
  const ask = async (url: string) => {
    try {
      return await http(url, { headers: { accept: "application/json" }, timeout: LIGHTNING_ADDRESS_TIMEOUT_MS });
    } catch (err) {
      throw new LightningAddressError(`${a.domain} could not be reached: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const pay = answerOf(await ask(`https://${a.domain}/.well-known/lnurlp/${encodeURIComponent(a.name)}`), a.domain);
  const callback = pay["callback"];
  const metadata = pay["metadata"];
  if (pay["tag"] !== "payRequest" || typeof callback !== "string" || typeof metadata !== "string") {
    throw new LightningAddressError(`${a.address} is not a Lightning address ${a.domain} knows`);
  }
  const min = Number(pay["minSendable"]);
  const max = Number(pay["maxSendable"]);
  if (Number.isFinite(min) && msat < min) throw new LightningAddressError(`${a.address} takes no less than ${Math.ceil(min / 1000)} sats`);
  if (Number.isFinite(max) && msat > max) throw new LightningAddressError(`${a.address} takes no more than ${Math.floor(max / 1000)} sats`);
  let url: URL;
  try {
    url = new URL(callback);
  } catch {
    throw new LightningAddressError(`${a.domain} named no address to ask for the invoice`);
  }
  if (url.protocol !== "https:") throw new LightningAddressError(`${a.domain} asks for the invoice over ${url.protocol.replace(":", "")}, not https`);
  url.searchParams.set("amount", String(msat));
  const got = answerOf(await ask(url.toString()), a.domain);
  const pr = got["pr"];
  if (typeof pr !== "string" || !pr) throw new LightningAddressError(`${a.domain} gave no invoice`);
  let inv;
  try {
    inv = decodeBolt11(pr);
  } catch (err) {
    throw new LightningAddressError(`${a.domain} gave an invoice that does not read: ${err instanceof Bolt11Error ? err.message : "not BOLT11"}`);
  }
  if (inv.msat !== msat) throw new LightningAddressError(`${a.domain} gave an invoice for ${inv.msat ?? "no"} msat, not the ${msat} msat asked`);
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(metadata))), (b) => b.toString(16).padStart(2, "0")).join("");
  if (inv.descriptionHash !== hash) throw new LightningAddressError(`${a.domain} gave an invoice that is not this address's (its description is not the one the address named)`);
  return { invoice: inv.invoice, address: a.address };
}
