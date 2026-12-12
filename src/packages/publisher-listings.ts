/**
 * This strut's ASKS to be listed (plans/index-listing.md §1, §6): the
 * publisher's side of a listing. A person clicks **List on <index>** in the
 * Packages tab; this strut seals a listing request with its PUBLIC key
 * (./listing.ts, the publisher's `sealListing`) and POSTs it to the index
 * strut beside the followed card (`…/index/catalog` → `…/index/requests`).
 * The index's key comes from the followed record, never from the network.
 *
 * The answers are kept in `<dataDir>/packages/listings.json` (plain JSON,
 * nothing secret). Whether the name is LISTED is read off the index's own
 * signed card, which ./indexes.ts already reads: our name with our public
 * key. So an operator's approval shows up without the index calling back.
 * After a release, `ping` tells every index we asked that our public
 * catalog moved (`POST …/index/ping { key }`, open there).
 *
 * A KEPT listing (`keep: true`, plans/store-keeps-the-file.md item 3) is
 * for a server no index can read — a desktop: the index keeps what this
 * strut SENDS it (./index-kept.ts). After every change to the public catalog
 * (Make public, a Release, a Roll back, a withdrawal), and at once when the
 * listing is asked, this strut sends the store its public catalog, sealed as
 * it is served, then every tar the store's answer asks for — each a release
 * of that very catalog, so only what was made public ever leaves. A send
 * that does not land (the store unreachable, busy or closing; the name still
 * waiting for the store's owner) is tried again every minute and at boot
 * (`retry`); one the store refuses (a limit, a takedown) shows its reason and
 * waits for the next change. Where it stands is the record's `send`.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { canonicalJson, type Catalog, type IndexLiveRow, type IndexRow } from "./card.js";
import { isKeptRow, tarIdOf } from "./index-kept.js";
import { indexBaseOf, type PackageIndexes } from "./indexes.js";
import { baseProblem, normalizeBase } from "./listing.js";
import type { Publisher } from "./publisher.js";

/** `<dataDir>/packages/listings.json`. */
export const LISTINGS_FILE = "listings.json";

/** How often a kept listing's send that did not land is tried again. */
export const KEPT_RETRY_MS = 60_000;

/** What a person asks for. */
export interface ListingAsk {
  /** Where this server is reached: an origin and at most one path segment. */
  base?: string;
  /** `true`: the index KEEPS this server's packages, which it sends (no `base`, `live` or `repos`). */
  keep?: true;
  description?: string;
  /** A homepage. */
  url?: string;
  /** Also list this server's public view. */
  live?: boolean;
  /** The packages this publisher keeps in git: name → `git+https://…` ref
   *  (`IndexRow.repos`); `{}` drops them, absent leaves the row's. */
  repos?: Record<string, string>;
}

/** Where a kept listing's send stands. */
export interface KeptSend {
  /** The `seq` of the public catalog sent last, or being sent. */
  seq: number;
  /** `sent`: the store holds that catalog and every file it keeps;
   *  `sending`: on its way, or tried again every minute until it lands;
   *  `refused`: the store said no, and it waits for the next change. */
  state: "sent" | "sending" | "refused";
  /** The store's refusal, or why the last try did not land. */
  reason?: string;
  at: string;
}

/** The last answer an index gave this strut. */
export interface ListingRecord {
  /** The followed index's id. */
  index: string;
  indexKey: string;
  prefix: string;
  base?: string;
  keep?: true;
  description?: string;
  url?: string;
  live?: boolean;
  repos?: Record<string, string>;
  status: "listed" | "pending" | "removed" | "refused" | "error";
  /** Why it waits, or why it was refused or failed. */
  reason?: string;
  /** The waiting request's id at the index. */
  id?: string;
  /** A kept listing's: the last send of the public catalog. */
  send?: KeptSend;
  at: string;
}

/** One followed index as the Packages tab draws its line. */
export interface ListingLine {
  index: string;
  label?: string;
  indexKey: string;
  /** Where requests go; absent when the card is a file no index strut serves. */
  requests?: string;
  /** Our name with our public key on the index's card, as last read. */
  listed: boolean;
  /** Listed, and the row names the index's own copy: the store keeps what this server sends. */
  kept?: true;
  /** The row under our name on the card. */
  row?: IndexRow;
  /** Another key holds our name there. */
  heldBy?: string;
  /** The live row under our name on the card: where the store reads a public view. */
  live?: IndexLiveRow;
  /** Why the card could not be read. */
  cardError?: string;
  /** What we asked last, and the answer. */
  asked?: ListingRecord;
}

export interface ListingOutcome {
  /** The index's HTTP status. */
  status: number;
  /** The index's answer, or `{ error }`. */
  answer: Record<string, unknown>;
  record: ListingRecord;
}

export interface PublisherListings {
  list(): Promise<ListingLine[]>;
  /** Ask a followed index to list this strut's name (or change its row). */
  ask(index: string, ask: ListingAsk): Promise<ListingOutcome>;
  /** Take this strut's row (or its waiting request) off a followed index. */
  withdraw(index: string): Promise<ListingOutcome>;
  /** The public catalog sealed by `key` moved: every index asked reads it
   *  again, and every store that keeps this server's packages is sent it.
   *  Best effort. */
  ping(key: string): Promise<void>;
  /** Send every kept listing's public catalog that has not landed: at boot
   *  and every `KEPT_RETRY_MS`. */
  retry(): Promise<void>;
  /** Stop: the sends under way are cut off and their state written, and
   *  none starts after. Nothing is written once it returns. */
  close(): Promise<void>;
}

export interface PublisherListingsDeps {
  file: string;
  indexes: PackageIndexes;
  publisher: Publisher;
  /** The public catalog sealed here now, as `GET /packages/catalog?public=1` serves it: what a kept listing sends. */
  publicCatalog?: () => Promise<{ card: Catalog; bytes: Buffer } | undefined>;
  /** One release's plain tar (the archive route's `format=tar`), by package and digest. */
  tarOf?: (pkg: string, digest: string) => Promise<Buffer>;
  fetch?: typeof fetch;
  now?: () => number;
}

const ASK_TIMEOUT_MS = 60_000;
const PING_TIMEOUT_MS = 10_000;
/** A release's plain tar is at most a store's limit (96 MB by default). */
const TAR_TIMEOUT_MS = 10 * 60_000;

/** A store's answer that is not a 2xx (`status`), or none at all (no `status`). */
class StoreAnswer extends Error {
  constructor(
    readonly status: number | undefined,
    message: string,
  ) {
    super(message);
  }
}

export function createPublisherListings(deps: PublisherListingsDeps): PublisherListings {
  const doFetch = deps.fetch ?? fetch;
  const iso = () => new Date(deps.now?.() ?? Date.now()).toISOString();

  const read = async (): Promise<Record<string, ListingRecord>> => {
    try {
      return (JSON.parse(await readFile(deps.file, "utf8")) as { listings?: Record<string, ListingRecord> }).listings ?? {};
    } catch (err: any) {
      if (err?.code === "ENOENT") return {};
      throw err;
    }
  };
  let writes: Promise<unknown> = Promise.resolve();
  /** Change one index's record, one write at a time; `undefined` writes nothing. */
  const update = (index: string, change: (prev: ListingRecord | undefined) => ListingRecord | undefined): Promise<ListingRecord | undefined> => {
    const next = writes.then(async () => {
      const all = await read();
      const record = change(all[index]);
      if (!record) return undefined;
      all[index] = record;
      await mkdir(dirname(deps.file), { recursive: true });
      const tmp = `${deps.file}.${randomBytes(4).toString("hex")}`;
      await writeFile(tmp, JSON.stringify({ listings: all }, null, 2));
      await rename(tmp, deps.file);
      return record;
    });
    writes = next.catch(() => undefined);
    return next;
  };
  // A kept listing asked again keeps where its send stands.
  const save = (record: ListingRecord) => update(record.index, (prev) => (record.keep && prev?.keep && prev.send && !record.send ? { ...record, send: prev.send } : record));
  const setSend = (index: string, send: KeptSend) => update(index, (prev) => (prev ? { ...prev, send } : undefined));

  const subOf = async (id: string) => {
    const sub = (await deps.indexes.list()).find((s) => s.id === id);
    if (!sub) throw new Error(`package_index_unknown: this strut server follows no index "${id}"`);
    return sub;
  };
  const baseOf = (urls: string[]) => urls.map((u) => indexBaseOf(u)).find((b): b is string => !!b);
  const requestsOf = (urls: string[]) => {
    const base = baseOf(urls);
    return base ? `${base}/index/requests` : undefined;
  };

  /** Seal, send, keep the answer. */
  const send = async (id: string, fields: Omit<ListingRecord, "index" | "indexKey" | "prefix" | "status" | "at" | "reason" | "id" | "send">, remove: boolean): Promise<ListingOutcome> => {
    const sub = await subOf(id);
    const to = requestsOf(sub.urls);
    if (!to) throw new Error(`listing_no_route: the index "${id}" serves its card as a file, not from an index strut server — ask its operator to list this server`);
    const sealed = await deps.publisher.sealListing({
      index: sub.key,
      ...(fields.base !== undefined ? { base: fields.base } : {}),
      ...(fields.keep ? { keep: true as const } : {}),
      ...(fields.description !== undefined ? { description: fields.description } : {}),
      ...(fields.url !== undefined ? { url: fields.url } : {}),
      ...(fields.live !== undefined ? { live: fields.live } : {}),
      ...(fields.repos !== undefined ? { repos: fields.repos } : {}),
      ...(remove ? { remove: true as const } : {}),
    });
    let status: number;
    let answer: Record<string, unknown>;
    try {
      const res = await doFetch(to, { method: "POST", headers: { "content-type": "application/json" }, body: canonicalJson(sealed), signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
      status = res.status;
      answer = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
      if (!res.ok && typeof answer["error"] !== "string") answer = { error: `${to} answered ${res.status}` };
    } catch (err) {
      status = 502;
      answer = { error: `listing_index_unreachable: ${to}: ${err instanceof Error ? err.message : String(err)}` };
    }
    const error = typeof answer["error"] === "string" ? (answer["error"] as string) : undefined;
    const said = answer["status"];
    const record: ListingRecord = {
      index: id,
      indexKey: sub.key,
      prefix: sealed.prefix,
      ...fields,
      status: error ? (/^listing_refused:/.test(error) ? "refused" : "error") : said === "listed" || said === "pending" || said === "removed" ? said : "error",
      ...(error ? { reason: error } : typeof answer["reason"] === "string" ? { reason: answer["reason"] as string } : {}),
      ...(typeof answer["id"] === "string" ? { id: answer["id"] as string } : {}),
      at: iso(),
    };
    return { status, answer, record: (await save(record)) ?? record };
  };

  // ── sending a kept listing's packages ────────────────────────────────────

  /** A kept listing the store has (or may yet have): listed, or waiting for its owner. */
  const sends = (r: ListingRecord | undefined): r is ListingRecord => !!r?.keep && (r.status === "listed" || r.status === "pending");
  let closed = false;
  const stopping = new AbortController();

  const call = async (url: string, init: RequestInit, ms: number): Promise<Record<string, unknown>> => {
    let res: Response;
    try {
      res = await doFetch(url, { ...init, signal: AbortSignal.any([stopping.signal, AbortSignal.timeout(ms)]) });
    } catch (err) {
      throw new StoreAnswer(undefined, `kept_unreachable: ${url}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const answer = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (!res.ok) throw new StoreAnswer(res.status, typeof answer["error"] === "string" ? (answer["error"] as string) : `${url} answered ${res.status}`);
    return answer;
  };
  /** A Buffer as a request body, not copied. */
const bodyOf = (b: Buffer): Uint8Array<ArrayBuffer> => new Uint8Array(b.buffer as ArrayBuffer, b.byteOffset, b.byteLength);
const needOf = (answer: Record<string, unknown>): string[] => (Array.isArray(answer["need"]) ? answer["need"].filter((n): n is string => typeof n === "string") : []);
  /** Tried again: the store did not answer, was busy or closing, or the name
   *  still waits for its owner. A limit, a takedown, anything else it refused
   *  and anything wrong here waits for the next change. */
  const triedAgain = (err: unknown, record: ListingRecord) =>
    err instanceof StoreAnswer && (err.status === undefined || err.status === 429 || err.status >= 500 || (record.status === "pending" && /^kept_not_listed:/.test(err.message)));

  /** Send the public catalog, then each tar the store asks for, once — unless
   *  that catalog was sent, or refused, already. */
  const sendOnce = async (id: string): Promise<void> => {
    const record = (await read())[id];
    if (!sends(record)) return;
    const current = await deps.publicCatalog?.();
    if (!current) return;
    const seq = current.card.seq;
    const last = record.send;
    if (last?.seq === seq && last.state !== "sending") return;
    if (last?.seq !== seq || last.state !== "sending") await setSend(id, { seq, state: "sending", at: iso() });
    try {
      const base = baseOf((await subOf(id)).urls);
      if (!base) throw new Error(`listing_no_route: the index "${id}" serves its card as a file, not from an index strut server`);
      const at = `${base}/index/kept/${current.card.key}`;
      let need = needOf(await call(`${at}/catalog`, { method: "POST", headers: { "content-type": "application/json" }, body: bodyOf(current.bytes) }, ASK_TIMEOUT_MS));
      const releases = Object.entries(current.card.packages).flatMap(([pkg, entry]) => entry.releases.map((release) => ({ pkg, release })));
      for (const wanted of [...need]) {
        // Only a release of the public catalog just sent ever leaves (r7).
        const found = releases.find((r) => tarIdOf(r.release) === wanted);
        if (!found) throw new Error(`kept_unknown: the store asked for ${wanted}, which no release of this server's public catalog names`);
        if (!deps.tarOf) throw new Error("kept_no_file: this strut server cannot read its releases' files");
        const tar = await deps.tarOf(found.pkg, found.release.digest);
        const sha256 = createHash("sha256").update(tar).digest("hex");
        if (found.release.tar && found.release.tar.sha256 !== sha256) {
          throw new Error(`kept_mismatch: ${found.pkg} ${found.release.version} packs here to sha256:${sha256}, not the sha256:${found.release.tar.sha256} its release names`);
        }
        need = needOf(await call(`${at}/tars/${sha256}`, { method: "PUT", headers: { "content-type": "application/x-tar" }, body: bodyOf(tar) }, TAR_TIMEOUT_MS));
      }
      if (need.length) throw new StoreAnswer(undefined, `kept_incomplete: the store still asks for ${need.join(", ")}`);
      await setSend(id, { seq, state: "sent", at: iso() });
    } catch (err) {
      await setSend(id, { seq, state: triedAgain(err, record) ? "sending" : "refused", reason: err instanceof Error ? err.message : String(err), at: iso() });
    }
  };
  // One send per index at a time; a change during one sends again after it.
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();
  const deliver = (id: string): Promise<void> => {
    if (closed) return Promise.resolve();
    const now = running.get(id);
    if (now) {
      again.add(id);
      return now;
    }
    const run = (async () => {
      try {
        for (;;) {
          again.delete(id);
          await sendOnce(id).catch(() => undefined);
          if (closed || !again.has(id)) break;
        }
      } finally {
        running.delete(id);
      }
    })();
    running.set(id, run);
    return run;
  };

  return {
    async list() {
      const pub = await deps.publisher.get();
      const asked = await read();
      const out: ListingLine[] = [];
      for (const sub of await deps.indexes.list()) {
        const line: ListingLine = { index: sub.id, ...(sub.label !== undefined ? { label: sub.label } : {}), indexKey: sub.key, listed: false, ...(asked[sub.id] ? { asked: asked[sub.id] } : {}) };
        const to = requestsOf(sub.urls);
        if (to) line.requests = to;
        try {
          // Read now: an operator's approval shows the moment it is sealed.
          const { card } = await deps.indexes.card(sub.id, { fresh: true });
          const row = pub?.name && Object.hasOwn(card.publishers, pub.name) ? card.publishers[pub.name] : undefined;
          if (row) {
            line.row = row;
            if (pub?.public && row.key === pub.public) {
              line.listed = true;
              if (isKeptRow(row)) line.kept = true;
            } else line.heldBy = row.key;
          }
          const live = pub?.name && card.live && Object.hasOwn(card.live, pub.name) ? card.live[pub.name] : undefined;
          if (live) line.live = live;
        } catch (err) {
          line.cardError = err instanceof Error ? err.message : String(err);
        }
        out.push(line);
      }
      return out;
    },
    async ask(id, ask) {
      const said = {
        ...(ask.description?.trim() ? { description: ask.description.trim() } : {}),
        ...(ask.url?.trim() ? { url: ask.url.trim() } : {}),
      };
      if (ask.keep) {
        if (ask.base !== undefined || ask.live !== undefined || ask.repos !== undefined) throw new Error("listing_invalid: a kept listing names no base, live or repos — the store keeps what this server sends");
        const out = await send(id, { keep: true, ...said }, false);
        if (sends(out.record)) {
          // Sent at once, whatever was sent before: asking again tries again.
          const current = await deps.publicCatalog?.();
          if (current) out.record = (await setSend(id, { seq: current.card.seq, state: "sending", at: iso() })) ?? out.record;
          void deliver(id);
        }
        return out;
      }
      const problem = baseProblem(ask.base, { allowHttp: true });
      if (problem) throw new Error(`listing_invalid: ${problem}`);
      return send(id, {
        base: normalizeBase(ask.base!),
        ...said,
        ...(ask.live !== undefined ? { live: ask.live } : {}),
        ...(ask.repos !== undefined ? { repos: ask.repos } : {}),
      }, false);
    },
    async withdraw(id) {
      return send(id, {}, true);
    },
    async ping(key) {
      // Every index asked, but one this strut took itself off: the record is the
      // LAST answer, and a failed or refused change leaves the row listed.
      const asked = Object.values(await read()).filter((r) => r.status !== "removed");
      const subs = await deps.indexes.list();
      await Promise.allSettled(
        asked.map(async (r) => {
          // A store that keeps this server's packages is sent them: it reads nothing here.
          if (r.keep) return deliver(r.index);
          const sub = subs.find((s) => s.id === r.index);
          const base = sub && baseOf(sub.urls);
          if (!base) return;
          const res = await doFetch(`${base}/index/ping`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }), signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
          await res.body?.cancel();
        }),
      );
    },
    async retry() {
      if (closed) return;
      await Promise.allSettled(Object.values(await read()).filter(sends).map((r) => deliver(r.index)));
    },
    async close() {
      closed = true;
      stopping.abort();
      while (running.size) await Promise.allSettled([...running.values()]);
      await writes;
    },
  };
}
