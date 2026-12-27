/**
 * SENDING THROUGH SPHINX (plans/people-and-hosts.md §4): the `sphinx`
 * capability, Support's three calls to the treasury daemon over its MESSAGE
 * token (`messageToken` on a `sphinx` wallet, src/payments/settings.ts) —
 * `POST /dm`, `POST /dm/:id/delete`, `PUT` / `DELETE /dm/photo`
 * (specs/LIGHTNING.md, "Support's DMs"). Strut no longer READS with the
 * token: the daemon hands each DM to `support/receive` itself (§5).
 *
 * Like the payer it is never on the shared bag. It is on the bag of a
 * first-party page's call shown to an admin, and of a run such an app
 * launched (`support-outbox`), and the withdrawals' `paid` hook sends a
 * payout's line through it (createStrut). Never on an agent's tools or a
 * host's call. With no daemon or no message token every call refuses
 * `not_available` (an NWC wallet has no Support, plans/support-chat.md
 * ruling 11).
 *
 * A refusal throws an Error whose message starts with the daemon's code
 * (`not_a_contact: …`, `too_long: …`, `not_deletable: …`).
 */

/** The daemon as Support reaches it: its URL and the message token. */
export interface SphinxDaemon {
  url: string;
  token: string;
}

/** A send's state as the daemon tells it: `sending` until the LSP answers
 *  (or while a publish that failed partway is settled), `failed` with
 *  nothing sent, `sent` otherwise. */
export type SphinxSendStatus = "sending" | "sent" | "failed";

/** One DM from Support. `id` is strut's own (1 to 128 printable characters):
 *  the daemon sends one id once, and a FAILED one again under it (Retry). */
export interface SphinxDm {
  id: string;
  /** A contact's pubkey (66 hex), or anyone's Sphinx address, where the
   *  daemon meets someone new first (3 sats). Never a tribe. */
  to: string;
  text?: string;
  /** The Sphinx id of the message quoted. */
  reply?: string;
  /** A file, its bytes as base64 (the daemon keeps none of them). */
  file?: { data: string; type: string; name?: string };
}

export interface SphinxCapability {
  /** `POST /dm`: the send as the daemon's feed shows it — its Sphinx id once
   *  it has one, its status, why it failed, and its `seq` there. */
  send(dm: SphinxDm): Promise<{ id?: string; status: SphinxSendStatus; error?: string; seq?: number }>;
  /** `POST /dm/:id/delete`: one of Support's own messages, for both sides. */
  delete(id: string): Promise<void>;
  /** `PUT /dm/photo { data, type }` → the URL Peel loads, sent as `img` on
   *  every message; `null` clears it (`DELETE /dm/photo`). */
  setPhoto(photo: { data: string; type: string } | null): Promise<{ url: string | null }>;
  /** `GET /dm/:id/file`: download and decrypt a worker's file on demand
   *  (up to `DM_FILE_MAX_BYTES`, matching Peel's 100 MB limit). */
  file?(id: string): Promise<{ bytes: Buffer; mediaType: string; name?: string }>;
}

/** Largest worker attachment fetched on demand (matching Peel's 100 MB limit). */
export const DM_FILE_MAX_BYTES = 100 * 1024 * 1024;

/** How long one call may take. A send waits about 10 s for the LSP's word. */
const CALL_TIMEOUT_MS = 10_000;
const SEND_TIMEOUT_MS = 30_000;
const FILE_TIMEOUT_MS = 180_000;

function fileNameOf(disposition: string | null): string | undefined {
  if (!disposition) return undefined;
  const star = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      // fall through to plain filename
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(disposition);
  return (plain?.[1] ?? plain?.[2])?.trim() || undefined;
}

/** A send's status as the daemon says it (`pending` is the LSP's PENDING, still going). */
export function sendStatusOf(v: unknown): SphinxSendStatus {
  if (v === "pending" || v === "sending") return "sending";
  if (v === "failed") return "failed";
  return "sent";
}

/** The capability over `daemon()`: the daemon and its message token now, or
 *  null for none. */
export function sphinxCapability(deps: { daemon: () => Promise<SphinxDaemon | null>; fetch?: typeof fetch }): SphinxCapability {
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const call = async (method: string, path: string, body?: unknown, timeout = CALL_TIMEOUT_MS): Promise<Record<string, unknown>> => {
    const d = await deps.daemon();
    if (!d) throw new Error("not_available: sending as Support needs this server's wallet to be a Sphinx daemon with its message token (LIGHTNING_DAEMON_MESSAGE_TOKEN)");
    let res: Response;
    try {
      res = await fetchImpl(`${d.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${d.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeout),
      });
    } catch (err) {
      throw new Error(`daemon_unreachable: the daemon did not answer: ${err instanceof Error ? err.message : String(err)}`);
    }
    const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const code = typeof b["code"] === "string" ? b["code"] : `http_${res.status}`;
      const error = typeof b["error"] === "string" ? b["error"].replace(/^[a-z_]+: /, "") : `HTTP ${res.status}`;
      throw new Error(`${code}: ${error}`);
    }
    return b;
  };
  return Object.freeze({
    async send(dm: SphinxDm) {
      const b = await call(
        "POST",
        "/dm",
        { id: dm.id, to: dm.to, ...(dm.text ? { text: dm.text } : {}), ...(dm.reply ? { reply: dm.reply } : {}), ...(dm.file ? { file: dm.file } : {}) },
        SEND_TIMEOUT_MS,
      );
      return {
        ...(typeof b["id"] === "string" && b["id"] ? { id: b["id"] } : {}),
        status: sendStatusOf(b["status"]),
        ...(typeof b["error"] === "string" && b["error"] ? { error: b["error"] } : {}),
        ...(typeof b["seq"] === "number" && Number.isSafeInteger(b["seq"]) ? { seq: b["seq"] } : {}),
      };
    },
    async delete(id: string) {
      await call("POST", `/dm/${encodeURIComponent(id)}/delete`);
    },
    async setPhoto(photo: { data: string; type: string } | null) {
      if (photo === null) {
        await call("DELETE", "/dm/photo");
        return { url: null };
      }
      const b = await call("PUT", "/dm/photo", { data: photo.data, type: photo.type }, SEND_TIMEOUT_MS);
      if (typeof b["url"] !== "string" || !b["url"]) throw new Error("daemon_error: the daemon answered no url for the picture");
      return { url: b["url"] };
    },
    async file(id: string) {
      const d = await deps.daemon();
      if (!d) throw new Error("not_available: reading Support files needs this server's wallet to be a Sphinx daemon with its message token (LIGHTNING_DAEMON_MESSAGE_TOKEN)");
      let res: Response;
      try {
        res = await fetchImpl(`${d.url}/dm/${encodeURIComponent(id)}/file`, {
          method: "GET",
          headers: { authorization: `Bearer ${d.token}` },
          signal: AbortSignal.timeout(FILE_TIMEOUT_MS),
        });
      } catch (err) {
        throw new Error(`daemon_unreachable: the daemon did not answer: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!res.ok) {
        const b = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        const code = typeof b["code"] === "string" ? b["code"] : `http_${res.status}`;
        const error = typeof b["error"] === "string" ? b["error"].replace(/^[a-z_]+: /, "") : `HTTP ${res.status}`;
        throw new Error(`${code}: ${error}`);
      }
      const declared = Number(res.headers.get("content-length") ?? 0);
      if (declared > DM_FILE_MAX_BYTES) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`too_large: the file is over ${DM_FILE_MAX_BYTES / 1024 / 1024} MB`);
      }
      let bytes: Buffer;
      if (res.body) {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
          total += chunk.byteLength;
          if (total > DM_FILE_MAX_BYTES) {
            await res.body.cancel().catch(() => {});
            throw new Error(`too_large: the file is over ${DM_FILE_MAX_BYTES / 1024 / 1024} MB`);
          }
          chunks.push(Buffer.from(chunk));
        }
        bytes = Buffer.concat(chunks, total);
      } else {
        bytes = Buffer.from(await res.arrayBuffer());
        if (bytes.byteLength > DM_FILE_MAX_BYTES) {
          throw new Error(`too_large: the file is over ${DM_FILE_MAX_BYTES / 1024 / 1024} MB`);
        }
      }
      const mediaType = (res.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim() || "application/octet-stream";
      const name = fileNameOf(res.headers.get("content-disposition"));
      return { bytes, mediaType, ...(name ? { name } : {}) };
    },
  });
}
