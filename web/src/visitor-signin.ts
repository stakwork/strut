// ── Signing a visitor in (plans/app-repos.md §5) ───────────────────────────
// The HOST page's side of a public app's sign-in: the app asks
// (`strut/visitor/sign-in`, ../app-host), this page signs the SELLER's
// challenge with a key and keeps the session. The app never sees a key.
// The seller is this strut server, or ANOTHER one whose public app this
// page hosts (`from`, ../remote-app): every call below takes it, and the
// session is kept per seller.
//
// Providers, one per method (src/visitors.ts verifies each):
//  - `key`: a non-extractable WebCrypto P-256 key, made at the first
//    sign-in and kept in this site's IndexedDB — one tap, one per browser.
//  - `nostr`: `window.nostr` (NIP-07) in this page signs a NIP-98 event for
//    `POST /visitors/session`, its `payload` the hash of the body carrying
//    the challenge.
//  - `lnurl`: a QR code any Lightning wallet signs (LUD-04); this page asks
//    until the wallet has.
//  - `sphinx`: the person's Sphinx account, through the native host this
//    page runs in (Peel): `sign_in` (specs/WALLET.md §1.2, ../native-pay
//    `signInAsk`) signs the challenge as a Lightning message; the account's
//    alias, when the answer carries one, goes as the visitor's `name`.
// A host's `ticket` is no provider: it arrives as `?ticket=` (./api).
//
// The session is the visitor's cookie, and the token the sign-in returned,
// kept in this site's localStorage under the seller: framed by another site
// the browser drops the cookie, and this page sends the token instead
// (ruled 4) — always, for another server's.
import { API_BASE } from "./api";
import type { SignInAsk, SignInAnswerOf } from "./native-pay";
import {
  PeelUpgradeApiError,
  peelUpgradeCancelMessage,
  peelUpgradeMessage,
  type PeelUpgradeCancelResult,
  type PeelUpgradeCreated,
  type PeelUpgradeStatus,
} from "./peel-upgrade";

export type SignInMethod = "key" | "ticket" | "lnurl" | "nostr" | "sphinx";

/** What this page keeps of a signed-in visitor. */
export interface VisitorSession {
  actor: string;
  token: string;
  exp: number;
}

/** Read at call time: ./api imports this module. One per seller: this
 *  server (its base path), or another one's base URL. */
const sessionKey = (from?: string) => `strut.visitorSession:${from ?? API_BASE}`;
/** Where the seller's sign-in routes are. */
const sellerBase = (from?: string) => from ?? API_BASE;
/** Another server's: no cookie of ours, nor the UI header its CORS does
 *  not name. */
const fetchInit = (from?: string): RequestInit => (from ? { credentials: "omit" } : {});

function storage(): Storage | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

/** The visitor signed in to the seller, unless their session ran out. */
export function visitorSession(from?: string, now = Date.now()): VisitorSession | null {
  try {
    const raw = storage()?.getItem(sessionKey(from));
    const s = raw ? (JSON.parse(raw) as VisitorSession) : null;
    if (s && typeof s.token === "string" && typeof s.actor === "string" && typeof s.exp === "number" && s.exp > now) return s;
  } catch {}
  return null;
}

export function setVisitorSession(s: VisitorSession | null, from?: string): void {
  try {
    if (s) storage()?.setItem(sessionKey(from), JSON.stringify(s));
    else storage()?.removeItem(sessionKey(from));
  } catch {}
}

/** The headers a signed-in visitor's request carries: its token as a
 *  bearer, or — where `Authorization` carries a credit token
 *  (`POST /public/mcp`) — as `x-strut-visitor`; and, to this server, the
 *  UI header, so the cookie counts where the browser sends it. */
export function visitorAuth(beside = false, from?: string): Record<string, string> {
  const s = visitorSession(from);
  return { ...(from ? {} : { "x-strut-ui": "1" }), ...(s ? (beside ? { "x-strut-visitor": s.token } : { authorization: `Bearer ${s.token}` }) : {}) };
}

/** What `GET /visitors` says: the methods this server offers, and who this
 *  page is signed in as. */
export interface VisitorInfo {
  methods: SignInMethod[];
  visitorKey: "root" | "domain";
  actor?: string;
}

export async function visitorInfo(from?: string): Promise<VisitorInfo> {
  const sent = visitorSession(from)?.token;
  const res = await fetch(`${sellerBase(from)}/visitors`, { ...fetchInit(from), headers: visitorAuth(false, from), cache: "no-store" });
  if (!res.ok) return { methods: [], visitorKey: "root" };
  const info = (await res.json()) as VisitorInfo;
  // The session this asked with ended (the server's secret rotated, it ran
  // out). One saved while it was out — a sign-in as the page loads — is not
  // the one the answer is about: kept.
  if (!info.actor && sent && visitorSession(from)?.token === sent) setVisitorSession(null, from);
  return info;
}

/** The methods this BROWSER can do of those offered: a key needs WebCrypto
 *  and IndexedDB, Nostr an extension in this page, Sphinx a native host
 *  that signs a visitor in (`sphinx`: ../native-pay `signInAsk`); a ticket
 *  is the host's. */
export function usableMethods(offered: readonly SignInMethod[], o: { sphinx?: boolean } = {}): SignInMethod[] {
  return offered.filter((m) => {
    if (m === "key") return typeof crypto !== "undefined" && !!crypto.subtle && typeof indexedDB !== "undefined";
    if (m === "nostr") return typeof window !== "undefined" && !!(window as { nostr?: unknown }).nostr;
    if (m === "sphinx") return !!o.sphinx;
    return m === "lnurl";
  });
}

async function challenge(from?: string): Promise<string> {
  const res = await fetch(`${sellerBase(from)}/visitors/challenge`, { ...fetchInit(from), cache: "no-store" });
  const body = (await res.json().catch(() => null)) as { challenge?: string; error?: string } | null;
  if (!res.ok || !body?.challenge) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  return body.challenge;
}

/** `POST /visitors/session`: the session, kept, or the server's refusal. */
async function postSession(body: string, headers: Record<string, string> = {}, from?: string): Promise<VisitorSession | { pending: true; [k: string]: unknown }> {
  const res = await fetch(`${sellerBase(from)}/visitors/session`, {
    ...fetchInit(from),
    method: "POST",
    headers: { "content-type": "application/json", ...(from ? {} : { "x-strut-ui": "1" }), ...headers },
    body,
    cache: "no-store",
  });
  const got = (await res.json().catch(() => null)) as (VisitorSession & { pending?: true; error?: string; code?: string }) | null;
  if (res.status === 202 && got?.pending) return got as { pending: true };
  if (!res.ok || !got?.token) {
    const msg = sentenceOf(got?.error) ?? got?.error ?? `${res.status} ${res.statusText}`;
    if (got?.code) throw new PeelUpgradeApiError(got.code, msg);
    throw new Error(got?.error ?? `${res.status} ${res.statusText}`);
  }
  const session = { actor: got.actor, token: got.token, exp: got.exp };
  setVisitorSession(session, from);
  return session;
}

const hex = (b: ArrayBuffer | Uint8Array) => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");

// ── `key`: a browser key ─────────────────────────────────────────────────

const DB = "strut-visitor";
const STORE = "keys";
const KEY_ID = "p256";

function idb<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      tx.oncomplete = () => open.result.close();
    };
  });
}

/** This site's key: made non-extractable at the first sign-in and kept as
 *  the CryptoKeyPair itself — its private half can sign here and never
 *  leave. `make: false` only reads it: undefined when this browser holds none. */
async function browserKey(make?: true): Promise<CryptoKeyPair>;
async function browserKey(make: false): Promise<CryptoKeyPair | undefined>;
async function browserKey(make = true): Promise<CryptoKeyPair | undefined> {
  const kept = await idb<CryptoKeyPair | undefined>("readonly", (s) => s.get(KEY_ID));
  if (kept || !make) return kept;
  const made = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  await idb("readwrite", (s) => s.put(made, KEY_ID));
  return made;
}

export async function signInWithKey(from?: string, inviteCode?: string): Promise<VisitorSession> {
  const [c, key] = await Promise.all([challenge(from), browserKey()]);
  const pub = await crypto.subtle.exportKey("raw", key.publicKey);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(c));
  return (await postSession(JSON.stringify({ challenge: c, method: "key", key: hex(pub), sig: hex(sig), ...(inviteCode ? { inviteCode } : {}) }), {}, from)) as VisitorSession;
}

// ── A withdrawal, signed by this browser's key (plans/browser-workers.md) ──
//
// A visitor who signed in with `key` has no Sphinx address for a payout to
// go to. This page asks them where it goes (components/WithdrawSheet.tsx),
// signs that with the key that signed them in, and posts it to the seller's
// `POST /visitors/withdraw`. The app's frame never sees the destination: it
// asked for an amount, and the host answered.

/** Whether the visitor signed in to the seller with this browser's own key. */
export function signedInWithKey(from?: string): boolean {
  return /^p256:/.test(visitorSession(from)?.actor ?? "");
}

/** Where a withdrawal goes: an invoice, whose amount it is; or a Lightning
 *  address and the amount. */
export type PayoutDestination = { invoice: string } | { address: string; msat: number };

/** What a withdrawal is signed over: the server's `payoutMessage`
 *  (src/payments/payouts.ts), held equal by visitor-signin.test.ts. */
export function payoutMessage(challenge: string, to: PayoutDestination): string {
  return "invoice" in to ? `strut-payout:${challenge}:${to.invoice}` : `strut-payout:${challenge}:${to.address}:${to.msat}`;
}

/** What the seller answers a withdrawal: `<package>/withdraw`'s answer. */
export interface WithdrawAnswer {
  state: "settled" | "pending" | "failed";
  key: string;
  msat: number;
  feeMsat: number;
  maxFeeMsat: number;
  error?: string;
}

/** A refusal's sentence, without its `code: `. */
const sentenceOf = (error: unknown) => (typeof error === "string" && error ? error.replace(/^[a-z_]+: /, "") : undefined);

/** Withdraw to `to`: a fresh challenge of the seller's, this browser's
 *  signature over it and the destination, then the route. Throws the
 *  seller's refusal as a sentence; a browser that no longer holds the key
 *  cannot sign, and is told so. */
export async function withdrawTo(to: PayoutDestination, from?: string): Promise<WithdrawAnswer> {
  const key = await browserKey(false);
  if (!key) throw new Error("this browser no longer holds the key you signed in with");
  const c = await challenge(from);
  const pub = await crypto.subtle.exportKey("raw", key.publicKey);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(payoutMessage(c, to)));
  const res = await fetch(`${sellerBase(from)}/visitors/withdraw`, {
    ...fetchInit(from),
    method: "POST",
    headers: { "content-type": "application/json", ...visitorAuth(false, from) },
    body: JSON.stringify({ challenge: c, key: hex(pub), sig: hex(sig), ...to }),
    cache: "no-store",
  });
  const got = (await res.json().catch(() => null)) as (WithdrawAnswer & { error?: string }) | null;
  if (!res.ok || !got?.state) throw new Error(sentenceOf(got?.error) ?? `${res.status} ${res.statusText}`);
  return got;
}

const payoutToKey = (from?: string) => `strut.payoutTo:${from ?? API_BASE}`;

/** The Lightning address the visitor last withdrew to at this seller, kept
 *  in this browser beside the session: typed once. */
export function savedPayoutAddress(from?: string): string | undefined {
  try {
    return storage()?.getItem(payoutToKey(from)) || undefined;
  } catch {
    return undefined;
  }
}

export function savePayoutAddress(address: string, from?: string): void {
  try {
    storage()?.setItem(payoutToKey(from), address);
  } catch {}
}

// ── Self-serve web-to-Peel upgrade (src/payments/peel-upgrade.ts) ─────────

/** Read Peel upgrade availability, minimum balance, link status, and any
 *  currently active upgrade invite. Returns null if unauthorized or missing. */
export async function fetchPeelUpgradeStatus(from?: string): Promise<PeelUpgradeStatus | null> {
  const res = await fetch(`${sellerBase(from)}/visitors/upgrade-to-peel`, {
    ...fetchInit(from),
    headers: visitorAuth(false, from),
    cache: "no-store",
  });
  if (!res.ok) return null;
  return (await res.json().catch(() => null)) as PeelUpgradeStatus | null;
}

/** Sign `strut-peel-upgrade:<challenge>:<app>:<msat>` with this browser's
 *  P-256 key and mint (or resume) a self-serve Peel upgrade invite. */
export async function createPeelUpgrade(app: string, msat: number, from?: string): Promise<PeelUpgradeCreated> {
  const key = await browserKey(false);
  if (!key) throw new PeelUpgradeApiError("no_browser_key", "this browser no longer holds the key you signed in with");
  const c = await challenge(from);
  const pub = await crypto.subtle.exportKey("raw", key.publicKey);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(peelUpgradeMessage(c, app, msat)));
  const res = await fetch(`${sellerBase(from)}/visitors/upgrade-to-peel`, {
    ...fetchInit(from),
    method: "POST",
    headers: { "content-type": "application/json", ...visitorAuth(false, from) },
    body: JSON.stringify({ challenge: c, key: hex(pub), sig: hex(sig), app, msat }),
    cache: "no-store",
  });
  const got = (await res.json().catch(() => null)) as (PeelUpgradeCreated & { error?: string; code?: string }) | null;
  if (!res.ok || !got?.code) {
    throw new PeelUpgradeApiError(got?.code, sentenceOf(got?.error) ?? `${res.status} ${res.statusText}`);
  }
  return got;
}

/** Sign `strut-peel-upgrade-cancel:<challenge>:<code>` with this browser's
 *  P-256 key and cancel an unredeemed Peel upgrade invite, returning sats. */
export async function cancelPeelUpgrade(code: string, from?: string): Promise<PeelUpgradeCancelResult> {
  const key = await browserKey(false);
  if (!key) throw new PeelUpgradeApiError("no_browser_key", "this browser no longer holds the key you signed in with");
  const c = await challenge(from);
  const pub = await crypto.subtle.exportKey("raw", key.publicKey);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(peelUpgradeCancelMessage(c, code)));
  const res = await fetch(`${sellerBase(from)}/visitors/upgrade-to-peel`, {
    ...fetchInit(from),
    method: "DELETE",
    headers: { "content-type": "application/json", ...visitorAuth(false, from) },
    body: JSON.stringify({ challenge: c, key: hex(pub), sig: hex(sig), code }),
    cache: "no-store",
  });
  const got = (await res.json().catch(() => null)) as (PeelUpgradeCancelResult & { error?: string; code?: string }) | null;
  if (!res.ok || !got?.code) {
    throw new PeelUpgradeApiError(got?.code, sentenceOf(got?.error) ?? `${res.status} ${res.statusText}`);
  }
  return got;
}

// ── `sphinx`: the person's Sphinx account, through the native wallet ─────

/** How a Sphinx sign-in ended: the session, or the wallet's refusal (the
 *  person declined, it wants a fresh tap, the seller's challenge did not
 *  check out). A refusal of the SERVER's — the signature did not hold —
 *  throws, as every provider's does. */
export type SphinxSignIn = { outcome: "signed"; session: VisitorSession } | Extract<SignInAnswerOf, { outcome: "refused" }>;

/** One `sign_in` of a fresh challenge of the seller's, then the session. */
export async function signInWithSphinx(ask: SignInAsk, from?: string, upgradeToken?: string): Promise<SphinxSignIn> {
  const c = await challenge(from);
  const r = await ask.sign(c);
  if (r.outcome !== "signed") return r;
  // The account's alias goes as the visitor's own name (plans/people-and-hosts.md §1).
  const session = (await postSession(
    JSON.stringify({
      challenge: c,
      method: "sphinx",
      key: r.key,
      sig: r.sig,
      ...(r.address ? { address: r.address } : {}),
      ...(r.alias ? { name: r.alias } : {}),
      ...(upgradeToken ? { upgradeToken } : {}),
    }),
    {},
    from,
  )) as VisitorSession;
  return { outcome: "signed", session };
}

/** A page's SILENT sign-in (`{ silent: true }`, @strut/kit/visitor), asked
 *  as it loads: the native wallet alone, and only its answer as it stands —
 *  Peel signs at once a page it holds a sign-in grant for (the page it opened
 *  from the worker's own invite) and refuses anything else, untapped, without
 *  a sheet. No strut sheet, no browser key made, no other method: null
 *  unless signed. A refusal, or a server that would not take the signature,
 *  is null too: the page's own button asks plainly. */
export async function signInSilently(
  methods: readonly SignInMethod[],
  sphinx: SignInAsk | undefined,
  from?: string,
  upgradeToken?: string,
  onError?: (err: unknown) => void,
): Promise<VisitorSession | null> {
  if (!sphinx || !methods.includes("sphinx")) return null;
  const r = await signInWithSphinx(sphinx, from, upgradeToken).catch((err) => {
    onError?.(err);
    return null;
  });
  return r?.outcome === "signed" ? r.session : null;
}

// ── `nostr`: NIP-07 + NIP-98 ─────────────────────────────────────────────

interface Nip07 {
  signEvent(e: { kind: number; created_at: number; tags: string[][]; content: string }): Promise<Record<string, unknown>>;
}

export async function signInWithNostr(from?: string): Promise<VisitorSession> {
  const nostr = (window as { nostr?: Nip07 }).nostr;
  if (!nostr) throw new Error("no Nostr extension in this browser");
  const body = JSON.stringify({ challenge: await challenge(from), method: "nostr" });
  const payload = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  const url = new URL(`${sellerBase(from)}/visitors/session`, location.href).toString();
  const signed = await nostr.signEvent({ kind: 27235, created_at: Math.floor(Date.now() / 1000), tags: [["u", url], ["method", "POST"], ["payload", payload]], content: "" });
  const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(signed))));
  return (await postSession(body, { authorization: `Nostr ${b64}` }, from)) as VisitorSession;
}

// ── `lnurl`: LNURL-auth by QR ────────────────────────────────────────────

export interface LnurlLogin {
  /** The bech32 LNURL to show (uppercase: a QR code's alphanumeric mode). */
  lnurl: string;
  /** Until when a wallet may sign it (ms). */
  exp: number;
  /** Ask whether the wallet has signed: the session, or null while not. */
  poll(): Promise<VisitorSession | null>;
}

export async function startLnurl(from?: string): Promise<LnurlLogin> {
  const c = await challenge(from);
  const got = (await postSession(JSON.stringify({ challenge: c, method: "lnurl" }), {}, from)) as { pending: true; k1: string; lnurl: string; exp: number };
  return {
    lnurl: got.lnurl,
    exp: got.exp,
    async poll() {
      const r = await postSession(JSON.stringify({ challenge: c, method: "lnurl", k1: got.k1 }), {}, from);
      return "pending" in r ? null : r;
    },
  };
}

/** A signed-in visitor's channel ticket (plans/app-repos.md §5.1): `POST
 *  /apps/:name/channel-ticket` as the visitor, for the public app at the
 *  version on screen. Refused while nobody is signed in. */
export async function visitorChannelTicket(name: string, version: string): Promise<{ ticket: string; exp: number }> {
  const res = await fetch(`${API_BASE}/apps/${encodeURIComponent(name)}/channel-ticket`, {
    method: "POST",
    headers: { "content-type": "application/json", ...visitorAuth() },
    body: JSON.stringify({ version }),
  });
  const body = (await res.json().catch(() => null)) as { ticket?: string; exp?: number; error?: string } | null;
  if (!res.ok || !body?.ticket) throw new Error(body?.error ?? `${res.status} ${res.statusText}`);
  return { ticket: body.ticket, exp: body.exp ?? 0 };
}

/** Sign out: the token forgotten, and this server's cookie cleared
 *  (another server's was never kept). */
export async function signOutVisitor(from?: string): Promise<void> {
  setVisitorSession(null, from);
  if (!from) await fetch(`${API_BASE}/visitors/session`, { method: "DELETE", headers: { "x-strut-ui": "1" } }).catch(() => {});
}
