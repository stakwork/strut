/**
 * The `/public` routes (plans/public-surface.md §3; decision 13, ruled):
 * what a person made public on this strut server, read by anyone, live.
 *
 * A route family of its own. Each route answers from the surface alone
 * (src/public-surface.ts) whatever the gate's mode, so a host whose gate
 * sits in front of an unkeyed strut (mcp's `/lab`) passes the prefix by
 * path and strut still serves nothing else; a route nobody mounted here
 * does not exist here. Paths mirror the private ones (`/public/workflows/
 * :name/flow` is `/workflows/:name/flow` for a public workflow), and so do
 * the shapes, minus what a visitor never reads: who launched or owns a
 * thing (actors are deferred), schedules, the job and conversation a run
 * belonged to, callback and MCP origins. Every answer carries
 * `access-control-allow-origin: *` (the store reads a publisher's items
 * from the visitor's browser) and no cookie.
 *
 * Reads, and `POST /public/mcp` (mounted by createStrut). `GET /public`
 * also lists what anyone may RUN (plans/paid-runs.md §2): price, reserve,
 * input and recent runs — never its definition unless that is public too.
 * And anyone may START one (§3): `POST /public/workflows/:name/run`
 * answers with a RUN TOKEN that opens that run's reads here — as far as the
 * item's `results` allows — and its cancel, and nothing else. A PRICED item
 * (work item 5, §4) needs a CREDIT TOKEN that covers its reserve —
 * `Authorization: L402 <macaroon>:<preimage>` — or answers 402 with an
 * L402 challenge; so does a priced TOOL (item 6), `POST /public/steps/
 * :type/run { config }`, which answers its output at once (src/public-tools.ts); the credit routes (`GET /public/credit`, `POST
 * /public/credit`, `POST /public/credit/claim`) read a token's balance,
 * sell more and hand a payer with no preimage its credential. The policy
 * behind a launch (the caps, the hold, the charge at the end) is
 * src/public-runs.ts; credit, src/public-credit.ts; the launch itself
 * createStrut's.
 * `/public-view`, the person's door to the record, is mounted by
 * createStrut behind the gate like any write.
 */
import { INVITE_PREVIEW_HEADERS, PEEL_ICON, PEEL_ICON_PATH, invitePreviewPage } from "./invite-preview.js";
import type { Context, Hono } from "hono";
import type { Flow, PublicVia, RunEvent, StepRegistry } from "./core.js";
import { RunArchiveError } from "./run-archive.js";
import type { RunStore } from "./store.js";
import { summarizeFromEvents } from "./store.js";
import type { WorkspaceStore } from "./workspace.js";
import type { ArtifactsCapability } from "./capabilities.js";
import { withFileLinks, type BuildInfo } from "./apps/build.js";
import { artifactIdOf } from "./artifact-refs.js";
import type { PublicSurfaceService } from "./public-surface.js";
import type { ListedRunnable, PublicSales } from "./public-runnable.js";
import { appOfDomain, declaredPaths, outputOnlySummary as outputOnly, publicEvent, publicSummary, relativeFile, stepHelpers } from "./public-surface.js";
import { runsPage } from "./runs.js";
import { blankSecrets, runSecrets } from "./run-secrets.js";
import { searchWorkflows } from "./search.js";
import { resolveStep } from "./steps/registry.js";
import { zodToFields } from "./ai/schemaHelpers.js";
import { fileLinkOf, FILE_LINK_PREFIX, isPublicRunToken, presentedRunToken, publicRunToken, VISITOR_HEADER, visitorOf } from "./auth.js";
import { smallPicture } from "./file-links.js";
import { isPriced, runnableReserve } from "./public-runnable.js";
import { parseAuthorization, tokenRefusal, type VerifiedToken } from "./l402.js";
import { CREDIT_PURCHASE_MAX_USD, CREDIT_PURCHASE_MIN_USD, type Credit, type CreditRefusal } from "./public-credit.js";
import { microsToUsd, priceOf, usdToMicros, type Micros } from "./payments/ledger.js";
import { PUBLIC_LAUNCHES_PER_MINUTE, PUBLIC_RUN_BODY_MAX_BYTES, PUBLIC_RUN_FILES_BODY_MAX_BYTES, PUBLIC_RUN_FILES_MAX_BYTES, PUBLIC_RUN_KEY_MAX, PUBLIC_RUN_WAIT_MAX_S, type PublicRuns } from "./public-runs.js";
import { parseAttachments, type Attachment } from "./ai/attachments.js";
import type { PublicTools } from "./public-tools.js";
import { defaultVisitorAddress } from "./visitor-address.js";
import { JOIN_EXPIRED_HEADERS, JOIN_HEADERS, joinClaimedPage, joinExpiredPage, joinLang, joinPage, joinQrScript } from "./public-join.js";
import type { ShortInviteResolution } from "./payments/invites.js";
import { renamedApp } from "./apps/renamed.js";
import { budgetRefusal, type BudgetRefusal } from "./pulse.js";
import { TEST_HEADER } from "./tests.js";

export interface PublicRouteDeps {
  surface: PublicSurfaceService;
  workspace: WorkspaceStore;
  store: RunStore;
  /** The live registry (it changes at every rebuild). */
  registry: () => StepRegistry;
  /** Where each registry step came from (`core` | `lib` | `custom`). */
  stepSources: () => Record<string, string>;
  artifacts?: ArtifactsCapability;
  /** The headers a run's file is served with (createStrut's sandbox:
   *  untrusted content, no script). */
  fileHeaders: (path: string) => Record<string, string>;
  /** A live run's state (`running`, `paused`, …), else `stale`. */
  liveStatus: (workflow: string, runId: string) => string;
  /** Requests per visitor address per minute (`PUBLIC_REQUESTS_PER_MINUTE`). */
  ratePerMinute?: number;
  /** Who a request is from (src/visitor-address.ts): the socket's peer, or
   *  `x-forwarded-for` read through the TRUSTED proxies createStrut was
   *  booted with. Absent: the default set. */
  visitorAddress?: (c: Context) => string;
  /** Does this request carry a live load test's token from that test's
   *  address (src/tests.ts `passes`)? Then the per-address budgets do not
   *  hold for it. Absent: none does. */
  passes?: (c: Context) => boolean;
  /** This server's base as the request reached it (an origin plus any
   *  mount path), for the apps' share links. Absent: the request's origin. */
  baseOf?: (c: Context) => string;
  /** The apps in the public view, each at the version it serves: what a
   *  visitor's host lists and frames (plans/public-surface.md §5). */
  apps?: {
    info(name: string): Promise<PublicAppInfo | null>;
    /** The document with the PUBLIC identity written in (`publicAppIdentity`). */
    document(name: string): Promise<{ version: string; html: string } | null>;
    /** The name an app goes by now (src/apps/moves.ts). */
    nameOf?(name: string): string;
  };
  /** The headers an app's document is served with (it runs: it is the app). */
  documentHeaders?: (path: string) => Record<string, string>;
  /** A visitor was served an app's page (src/apps/monitor.ts `opened`). */
  opened?: (app: string, c: Context) => void;
  /** The app that opens in place of `name` while `name` is not in the public
   *  view: for `strut/tasks`, the box's worker page (src/apps/tasks-link.ts
   *  `boxWorkerPage`). Null or left out: none. */
  standIn?: (name: string) => Promise<string | null | undefined>;
  /** A LINKED BOX's page in the public view (`PublicApp.peer`,
   *  plans/peer-work-pages.md): copy the version that peer has live, when
   *  it is new, before the page is listed or served
   *  (src/apps/peer-pages.ts `ensure`). Never throws. */
  copyPeerPage?: (name: string, peer: string) => Promise<void>;
  /** A worker invite's short link (`GET /public/i/:code`): active with its full join link, claimed when already used, or expired otherwise. */
  inviteLink?: (short: string, base: string) => Promise<ShortInviteResolution | undefined>;
  /** The server's name (its brand's, src/brand.ts), for the invite page. */
  serverName?: () => Promise<string | undefined>;
  /** The brand's look (src/brand.ts `brandStylesFor`), for a visitor's page:
   *  `GET /public/brand[?app=]`. */
  brandStyles?: (appName?: string) => Promise<unknown>;
  /** What anyone may run, and for how much (plans/paid-runs.md §2,
   *  `listRunnable`): `GET /public`'s `runnable`. */
  runnable?: () => Promise<ListedRunnable[]>;
  /** What this server has been paid for credit, in sats (`salesOf`): `GET
   *  /public`'s `sales`, when something here is priced. */
  sales?: () => Promise<PublicSales | undefined>;
  /** Public RUNS (plans/paid-runs.md §3): the launch, the launcher's reads
   *  with the run token, cancel. Absent: nothing launches here. */
  launches?: PublicLaunchDeps;
  /** Credit (plans/paid-runs.md §4, src/public-credit.ts): a priced item's
   *  token, its 402, the credit routes. Absent: nothing priced runs here. */
  credit?: Credit;
  /** Anyone's call of a runnable step (plans/paid-runs.md §6, work item 6;
   *  src/public-tools.ts). Absent: no step is called here. */
  tools?: PublicTools;
}

/** What the launch and cancel routes need of the server. */
export interface PublicLaunchDeps {
  runs: PublicRuns;
  /** Why nothing new starts now (the drain, src/drain.ts), else undefined. */
  draining(): string | undefined;
  /** Why the workflow refuses every launch now (disabled), else undefined. */
  disabled(name: string): Promise<string | undefined>;
  /** The workflow's own cost cap in dollars (`resolveRunCap` over its
   *  `maxRunCostUsd`); undefined when it cannot be read. */
  workflowCap(name: string): Promise<number | undefined>;
  /** Launch the run detached, as published, `origin: "public"`, under the
   *  id the caps minted, with its cap (`RunOptions.maxCostUsd`) and, when
   *  priced, the credit token's id (`run.start.credit`), and the files the
   *  launch carried (an item with `attachments: true`). */
  launch(flow: Flow, input: unknown, o: { runId: string; maxCostUsd?: number; credit?: string; visitor?: string; via?: PublicVia; actor?: string; attachments?: Attachment[] }): void;
  /** Cancel a live run's tree: 202, or why not (404, 409). */
  cancel(name: string, runId: string): Promise<{ status: 202 | 404 | 409; body: Record<string, unknown> }>;
  /** Launches one visitor address may make a minute (`PUBLIC_LAUNCHES_PER_MINUTE`). */
  perMinute?: number;
}

/** What a public launch answers, whichever door it came through: the
 *  route's status, body and headers, as data — `POST
 *  /public/workflows/:name/run` sends it as it is, a visitor's app page
 *  (`run/launch` through `POST /public/mcp`) reads it into its tool result
 *  (src/public-surface.ts `visitorRuns`). */
export interface PublicLaunchOutcome {
  status: 202 | 400 | 401 | 402 | 403 | 404 | 409 | 413 | 429 | 503;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
  /** The key the launch went under when `defaultKey` made it. */
  key?: string;
}

/** One public launch (§3's order): who, what, and the credential. */
export interface PublicLaunchRequest {
  name: string;
  /** The caller's address (`visitorAddress`): the launch budget and the
   *  challenge's allowance. */
  who: string;
  /** A live load test's token from its own address (`passes`): the
   *  address's launch budget does not hold. */
  pass?: boolean;
  /** `Authorization` as sent: a credit token as `L402 <macaroon>:<preimage>`. */
  authorization?: string | undefined;
  /** The body (`{ input?, key? }`, and `attachments` for an item that takes
   *  files), read only once the budget, the item and the drain have
   *  answered — at most `max` bytes, which the item decides; or the refusal
   *  reading it came to (too big, not JSON). */
  readBody: (max: number) => Promise<{ body: unknown } | { refused: PublicLaunchOutcome }>;
  /** What scopes a `key` when no credit token does (the visit, for a
   *  visitor's page). Default: the address. */
  scope?: string;
  /** A visitor's page's launch: the visit's hash, on the run's `run.start`
   *  (plans/paid-runs.md §10) — what lets that visit read it back. */
  visitor?: string;
  /** The app whose page launched it, on the run beside the visit (`via`). */
  app?: string;
  /** Nobody's use of that app (`AppRef.use`): the run is marked as a load
   *  test's is, and pays its budgets like any other. */
  notUse?: boolean;
  /** A SIGNED-IN visitor's launch (plans/app-repos.md §5): the actor their
   *  session names — a key they proved they hold (`p256:…`, `secp:…`). The
   *  run's `actor`, who it was for and whose name its writes carry; never
   *  its `principal`, so it gets no secrets and bills nobody new. It also
   *  scopes a free launch's `key` in place of the address. */
  actor?: string;
  /** The key a PRICED launch is sent under when its body names none, made
   *  from the input as the workflow's `input:` block parsed it (an agent's
   *  door, src/public-agents.ts): a retry with the same input — fields in
   *  any order — joins the run in flight. Scoped by the credit token, so
   *  never applied to a free launch, whose callers share an address. */
  defaultKey?: (input: unknown) => string;
}

/** One public tool call (§3's order), whichever door it came through. */
export interface PublicCallRequest {
  type: string;
  /** The caller's address: the calls' budget, its share of calls in flight. */
  who: string;
  /** A live load test's token from its own address (`passes`): neither
   *  holds. */
  pass?: boolean;
  /** `Authorization` as sent: a credit token as `L402 <macaroon>:<preimage>`. */
  authorization?: string | undefined;
  /** The body (`{ config }` and nothing else), read only once the budget,
   *  the door and the drain have answered; or the refusal reading it came to. */
  readBody: () => Promise<{ body: unknown } | { refused: PublicLaunchOutcome }>;
}

/** An answer of the doors below, as data: the route's status, body and
 *  headers. */
export interface PublicAnswer {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

/** What `publicRoutes` hands back to the server: the doors a second front
 *  door shares — a visitor's page's `run/launch` and an agent's tools on
 *  `POST /public/mcp` (plans/paid-runs.md §10) — so admission, budgets,
 *  caps, price, keys and drain are ONE code path whichever way a caller
 *  came. */
export interface PublicDoors {
  launch(r: PublicLaunchRequest): Promise<PublicLaunchOutcome>;
  /** A tool's call: the calls' per-address budget, the drain, the body, then
   *  src/public-tools.ts `call`. */
  call(r: PublicCallRequest): Promise<PublicAnswer>;
  /** The launcher's view of a public run, with its RUN TOKEN (§3): 404 for a
   *  token that is not that run's. `wait` holds while it is in flight (s,
   *  at most `PUBLIC_RUN_WAIT_MAX_S`). */
  run(r: { name: string; runId: string; token: string | undefined; wait?: number }): Promise<PublicAnswer>;
  /** A credit token's balance (`GET /public/credit`). */
  credit(r: { authorization: string | undefined }): Promise<PublicAnswer>;
  /** A payer with no preimage (`POST /public/credit/claim`): the macaroon alone. */
  claim(r: { macaroon: string; who: string }): Promise<PublicAnswer>;
  /** What anyone may run here, and for how much (`GET /public`'s `runnable`). */
  runnable(): Promise<ListedRunnable[]>;
  /** `GET /public` itself: everything the public view shows. */
  listing(): Promise<PublicListing>;
  /** Count one request against `who`'s `/public` budget (1200 a minute):
   *  its refusal (`address.requests`, counted) when it is over, else null —
   *  for a request served outside the prefix (`GET /llms.txt`, the sign-in
   *  routes). `pass`: a live load test's token from its address, never
   *  over. */
  overBudget(who: string, pass?: boolean): BudgetRefusal | null;
}

/** `GET /public`: what the public view shows, and what anyone may run. */
/** What this server's public view lets another strut UI do with it
 *  (specs/API.md §17.9): `remote` — its public apps may be hosted by any
 *  strut UI, `?app=<name>&public=1&from=<this server>`, its `POST
 *  /public/mcp` answering such a page across origins. A version, raised when
 *  what such a host may rely on changes; absent on a strut from before it. */
export const PUBLIC_HOST = { remote: 1 } as const;

export interface PublicListing {
  /** What another strut UI may do with this server's public view. */
  host: typeof PUBLIC_HOST;
  workflows: Array<{ name: string; activeVersion: string; versions: string[]; description?: string; category?: string; runs: boolean }>;
  steps: Array<{ type: string; source: string; description?: string; effect?: string }>;
  concepts: Array<{ name: string; description?: string; pages: number }>;
  types: string[];
  apps: PublicAppInfo[];
  runnable: ListedRunnable[];
  /** What this server has been paid for credit, in sats: all time and the
   *  last 30 days. Absent when nothing here is priced. */
  sales?: PublicSales;
}

/** A public app's share links on `base` (this server as the person reaches
 *  it, with any mount path such as `/lab`): `link` the visitor's page
 *  (web/src/page.ts `pickPage`: `?app=&solo=1&public=1`), `peelLink` the
 *  same opened in Peel (its `PublicAppLink`). Never built by hand. */
export function publicAppLinks(base: string, name: string): { link: string; peelLink: string } {
  const link = `${base.replace(/\/+$/, "")}/?app=${encodeURIComponent(name)}&solo=1&public=1`;
  return { link, peelLink: `peel://open?url=${encodeURIComponent(link)}` };
}

/** A public app as a visitor's host reads it. */
export interface PublicAppInfo {
  name: string;
  /** Its share links (`publicAppLinks`), from the request's base. */
  link?: string;
  peelLink?: string;
  /** The version the public view serves: the held release's. */
  version: string;
  title: string;
  description?: string;
  icon?: string;
  /** The browser features the version's frame is granted (`app.yaml`'s
   *  `permissions:`), which a visitor's host sets before the document loads. */
  permissions?: string[];
  /** The hosts the version's pictures may come from (`app.yaml`'s
   *  `csp.resourceDomains`, already in its document's CSP): a visitor's host
   *  loads a picture from one for the page when asked. */
  resourceDomains?: string[];
  /** The wallet connection the version REQUESTS (its `dist/build.json`'s
   *  `wallet`, as a member's host reads it, specs/WALLET.md §1.1): what a
   *  native host's connect sheet asks the visitor for. Nothing else of the
   *  build is shown. */
  wallet?: BuildInfo["wallet"];
  /** Where the visitor's account widget sits by default (`app.yaml`'s `account:`). */
  account?: BuildInfo["account"];
}

/** Every path this module serves: what the gate opens to anyone — its
 *  reads by path, and these POSTs by name. */
export const PUBLIC_PATH = /^\/public(?:\/|$)/;
/** The POSTs anyone may make: a visitor's page calling its app, a launch,
 *  the launcher's cancel, a tool's call, buying credit and claiming it.
 *  Exported from the package (src/index.ts) with `PUBLIC_PATH`, so a host
 *  whose own gate stands in front of strut (mcp's `/lab`) passes exactly
 *  these. */
export const PUBLIC_POST = /^\/public\/(?:mcp|credit|credit\/claim|workflows\/[^/]+\/(?:run|runs\/[^/]+\/cancel)|steps\/.+\/run)$/;

/** How long the launcher's view waits, once the run ended, for its charge
 *  before it answers `charge_pending`. */
const LAUNCHER_CHARGE_WAIT_MS = 2000;
/** Requests one visitor address may make to `/public` in a minute. */
export const PUBLIC_REQUESTS_PER_MINUTE = 1200;
/** Tool calls one visitor address may make in a minute (beside launches'
 *  60): a call answers at once, and a priced one's 402 round trip counts. */
export const PUBLIC_TOOL_CALLS_PER_MINUTE = 120;
/** Reads of one run's files by link (`/public/files/`) in a minute, all
 *  links together: their own budget, never a visitor's or a worker's, so a
 *  scan's 600 thumbnails cost the worker none of their calls. */
export const FILE_LINK_READS_PER_MINUTE = 2400;

/** A credit refusal as the route answers it: its status, `code`, and a
 *  `Retry-After` when it says one. A 401 names the scheme. */
function creditRefusal(c: Context, r: Pick<CreditRefusal, "status" | "code" | "error" | "retryAfter">): Response {
  const headers: Record<string, string> = {};
  if (r.retryAfter !== undefined) headers["retry-after"] = String(r.retryAfter);
  if (r.status === 401) headers["www-authenticate"] = `L402 error="${r.code}"`;
  return c.json({ error: r.error, code: r.code }, r.status, headers);
}

const enc = encodeURIComponent;
/** The link a public run event carries for an agent session. */
export const publicTranscriptUrl = (workflow: string, runId: string, path: string) =>
  `/public/workflows/${enc(workflow)}/runs/${enc(runId)}/transcripts/${path.split("/").map(enc).join("/")}`;

/** A run's declared artifacts as its launcher opens them: a file here at
 *  its `/public` link (the run token goes beside it, `?t=`), an absolute
 *  link or inline content as declared. */
function launcherArtifacts(name: string, runId: string, output: unknown): Array<Record<string, unknown>> | undefined {
  const list = (output as { artifacts?: unknown } | null | undefined)?.artifacts;
  if (!Array.isArray(list)) return undefined;
  const base = `/public/workflows/${enc(name)}/runs/${enc(runId)}/files/`;
  const link = (p: string) => base + p.split("/").map(enc).join("/");
  const out: Array<Record<string, unknown>> = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    if (typeof r["title"] !== "string") continue;
    // Its own id, else its path, url, app or title, as every reader keys it.
    const id = artifactIdOf(r);
    if (!id) continue;
    const entry: Record<string, unknown> = { id, title: r["title"] };
    for (const k of ["kind", "label", "summary"]) if (typeof r[k] === "string") entry[k] = r[k];
    const path = relativeFile(r["path"]);
    if (path) entry["url"] = link(path);
    else if (typeof r["url"] === "string" && /^https?:\/\//i.test(r["url"])) entry["url"] = r["url"];
    const render = relativeFile(r["render"]);
    if (render) entry["render"] = link(render);
    if (r["content"] !== undefined && r["content"] !== null) entry["content"] = r["content"];
    out.push(entry);
  }
  return out;
}

export function publicRoutes(app: Hono<any>, deps: PublicRouteDeps): PublicDoors {
  const { surface, workspace, store } = deps;
  const visitorAddress = deps.visitorAddress ?? defaultVisitorAddress;
  const notPublic = (c: Context, what: string) => c.json({ error: `${what} is not public on this strut server` }, 404);

  // Before every route below: a browser on another origin may read these
  // (the store draws a publisher's items in the visitor's browser), a
  // preflight is answered here, and each visitor address has a budget per
  // minute. Reads and the visitor door only: a write elsewhere under the prefix gets no CORS.
  const limit = deps.ratePerMinute ?? PUBLIC_REQUESTS_PER_MINUTE;
  const counts = new Map<string, { minute: number; n: number }>();
  /** Count one request of `who`'s: over this minute's budget (`max`)? */
  const overRequestBudget = (who: string, max = limit): boolean => {
    const minute = Math.floor(Date.now() / 60_000);
    const at = counts.get(who);
    if (!at || at.minute !== minute) {
      if (counts.size > 10_000) for (const [k, v] of counts) if (v.minute !== minute) counts.delete(k);
      counts.set(who, { minute, n: 1 });
      return false;
    }
    return ++at.n > max;
  };
  const publicMiddleware = async (c: Context, next: () => Promise<void>) => {
    const method = c.req.method;
    if (method === "OPTIONS") {
      return c.body(null, 204, {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, POST",
        // `authorization`: a launcher's run token as a Bearer, a credit token as L402.
        // `x-strut-visit`: a visitor's page's host names the visit (§10);
        // `x-strut-visitor`: a signed-in visitor's token beside a credit
        // token (plans/app-repos.md §5.2). `mcp-method` / `mcp-name`: what
        // an MCP client may send beside a request whose envelope names a
        // newer protocol version. `x-strut-test`: a load test's token
        // (src/tests.ts), which lifts the address's budgets.
        "access-control-allow-headers": `content-type, accept, authorization, mcp-protocol-version, mcp-method, mcp-name, x-strut-visit, x-strut-visitor, ${TEST_HEADER}`,
        "access-control-max-age": "600",
      });
    }
    // Reads, a visitor's page calling its app (`POST /public/mcp`), and a
    // launch and its cancel (plans/paid-runs.md §3).
    if (method !== "GET" && method !== "HEAD" && !(method === "POST" && PUBLIC_POST.test(c.req.path))) return next();
    // A file link's read counts against its run's link budget (a key no
    // address can be), else the address's, which a load test's token from
    // its address skips.
    const linked = fileLinkOf(c);
    const own = linked ? { key: `files:${linked.runId}`, limit: FILE_LINK_READS_PER_MINUTE } : undefined;
    if (own ? overRequestBudget(`\0${own.key}`, own.limit) : !deps.passes?.(c) && overRequestBudget(visitorAddress(c))) {
      return c.json(budgetRefusal(own ? "file-link.requests" : "address.requests", `too many requests: ${own?.limit ?? limit} a minute`), 429, { "access-control-allow-origin": "*", "retry-after": "60" });
    }
    c.header("access-control-allow-origin", "*");
    // A browser's L402 client reads the challenge's header.
    c.header("access-control-expose-headers", "www-authenticate, retry-after");
    await next();
    // A handler that answers with a Response of its own — `POST /public/mcp`,
    // the MCP door's — never carries what `c.header` set: without this a
    // visitor's page hosted by ANOTHER strut UI (specs/API.md §17.9) passes
    // the preflight and then cannot read the answer.
    if (!c.res.headers.get("access-control-allow-origin")) {
      const res = new Response(c.res.body, c.res);
      res.headers.set("access-control-allow-origin", "*");
      res.headers.set("access-control-expose-headers", "www-authenticate, retry-after");
      c.res = res;
    }
  };
  // One registration: Hono's `/public/*` matches `/public` too.
  app.use("/public/*", publicMiddleware);

  // A worker invite's page (plans/human-steps.md §5.8, src/public-join.ts):
  // static but for the server's name ("Acme invites you") and the worker's
  // language (`?lang=`, else the `join_lang` cookie, else the browser's), the invite after `#` read by its
  // own script and never sent.
  app.get("/public/join", async (c) => {
    const lang = joinLang(c.req.query("lang"), c.req.header("accept-language"), c.req.header("cookie"));
    return c.body(joinPage(await deps.serverName?.().catch(() => undefined), lang), 200, { ...JOIN_HEADERS });
  });
  // A worker invite's SHORT link: the join link is too long to send, so strut
  // sends `/public/i/<code>`. It answers the preview chat apps draw (Open Graph
  // tags, src/invite-preview.ts) and sends a browser on to the join link by a
  // meta refresh, its `#…` kept. Only while the invite is open; never cached.
  app.get("/public/i/:code", async (c) => {
    const base = deps.baseOf?.(c) ?? new URL(c.req.url).origin;
    const rawLang = c.req.query("lang")?.trim();
    const lang = joinLang(rawLang, c.req.header("accept-language"), c.req.header("cookie"));
    const [resolved, siteName] = await Promise.all([
      deps.inviteLink?.(c.req.param("code") ?? "", base).catch(() => undefined),
      deps.serverName?.().catch(() => undefined),
    ]);
    if (resolved?.status === "active") {
      const forwardLang = Boolean(rawLang);
      const url = `${base.replace(/\/+$/, "")}/public/i/${c.req.param("code")}${forwardLang ? `?lang=${encodeURIComponent(lang)}` : ""}`;
      return c.body(invitePreviewPage({ link: resolved.link, url, base, siteName, lang, forwardLang }), 200, { ...INVITE_PREVIEW_HEADERS });
    }
    // A no-Peel invite's: straight on to its app, signed in by the ticket the link carries.
    if (resolved?.status === "signIn") {
      c.header("cache-control", "no-store");
      c.header("referrer-policy", "no-referrer");
      return c.redirect(resolved.link, 302);
    }
    if (resolved?.status === "claimed") {
      return c.body(joinClaimedPage(siteName, lang, resolved.peelLink), 410, { ...JOIN_EXPIRED_HEADERS });
    }
    return c.body(joinExpiredPage(siteName, lang), 404, { ...JOIN_EXPIRED_HEADERS });
  });
  app.get(PEEL_ICON_PATH, (c) => c.body(PEEL_ICON, 200, { "content-type": "image/png", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" }));
  // The brand's LOOK (src/brand.ts): the style variables strut's host hands
  // a visitor's page and draws its own frame around it in, so a worker sees
  // one look from the loading screen on. A color, a radius, a font — what
  // every visitor sees anyway; the name already rides in each document.
  app.get("/public/brand", async (c) => {
    const appName = c.req.query("app") || undefined;
    return c.json({ styles: (await deps.brandStyles?.(appName).catch(() => null)) ?? null }, 200, { "cache-control": "public, max-age=60" });
  });
  app.get("/public/join/qrcode.js", async (c) =>
    c.body(await joinQrScript(), 200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff" }),
  );

  /** The workflow when it is public, else the 404 to answer. */
  const publicWorkflow = async (c: Context) => {
    const name = c.req.param("name") ?? "";
    const w = await surface.workflow(name);
    if (!w) return notPublic(c, `workflow "${name}"`);
    const meta = await workspace.getWorkflowMetadata(name);
    if (!meta) return notPublic(c, `workflow "${name}"`);
    return { name, w, meta };
  };

  /** A run this request may read, and how much of it: `all` — its
   *  workflow's runs are public, or it is the launcher's (the run token) and
   *  the item shows its launcher the whole run (`results: "run"`); `output`
   *  — the launcher's, the summary and the declared artifacts' files alone
   *  (plans/paid-runs.md §3, "What the launcher reads"). A launcher's run is
   *  one this server launched in public, whether or not its workflow is. */
  type OpenRun = { name: string; runId: string; events: RunEvent[]; open: "all" | "output"; launcher: boolean };
  const publicRun = async (c: Context): Promise<OpenRun | Response> => {
    const name = c.req.param("name") ?? "";
    const runId = c.req.param("runId") ?? "";
    // A run id is one path segment: anything else could name another
    // workflow's run through the file store's directories.
    if (!runId || /[/\\]|\.\./.test(runId)) return c.json({ error: `no run "${runId}" of "${name}"` }, 404);
    const token = presentedRunToken(c);
    if (deps.launches && token !== undefined && isPublicRunToken(name, runId, token)) {
      const events = await store.getRunEvents(name, runId);
      const start = events.find((e) => e.type === "run.start");
      // Right after its 202 a run may not have written `run.start` yet.
      if (start ? start.origin !== "public" : !deps.launches.runs.pending(name, runId)) return c.json({ error: `no run "${runId}" of "${name}"` }, 404);
      const all = (await surface.workflow(name))?.runs || (await surface.runnable("workflow", name))?.results === "run";
      return { name, runId, events, open: all ? "all" : "output", launcher: true };
    }
    const got = await publicWorkflow(c);
    if (got instanceof Response) return got;
    if (!got.w.runs) return notPublic(c, `the runs of "${got.name}"`);
    const events = await store.getRunEvents(got.name, runId);
    if (!events.length) return c.json({ error: `no run "${runId}" of "${got.name}"` }, 404);
    return { name: got.name, runId, events, open: "all", launcher: false };
  };
  /** The run, when this request may read all of it. */
  const wholeRun = async (c: Context): Promise<OpenRun | Response> => {
    const got = await publicRun(c);
    if (got instanceof Response || got.open === "all") return got;
    return c.json({ error: `the run's events, transcripts and files are not public: "${got.name}" shows its launcher the output alone` }, 404);
  };
  /** The files a run's output declares, as relative paths. */
  const declaredFiles = async (got: OpenRun): Promise<Set<string>> =>
    declaredPaths((await store.getRunSummary(got.name, got.runId))?.output);

  const listedWorkflows = async () => {
    const s = await surface.get();
    const all = new Map((await workspace.listWorkflows()).map((w) => [w.name, w]));
    return s.workflows.flatMap((p) => {
      const w = all.get(p.name);
      if (!w) return [];
      return [{
        name: w.name,
        activeVersion: w.activeVersion,
        versions: w.versions,
        ...(w.description ? { description: w.description } : {}),
        ...(w.category ? { category: w.category } : {}),
        runs: !!p.runs,
      }];
    });
  };

  const listedSteps = async () => {
    const registry = deps.registry();
    const sources = deps.stepSources();
    return (await surface.get()).steps.flatMap((type) => {
      const def = registry[type];
      if (!def) return [];
      return [{
        type,
        source: sources[type] ?? "core",
        ...(def.description ? { description: def.description } : {}),
        ...(def.effect === "read" || def.effect === "write" ? { effect: def.effect } : {}),
      }];
    });
  };

  // ── The surface ─────────────────────────────────────────────────────────

  const listing: PublicDoors["listing"] = async () => {
    const s = await surface.get();
    const tree = s.concepts.length ? await surface.conceptTree() : undefined;
    const roots = tree ? tree.concepts.filter((x) => !x.parent) : [];
    return {
      host: PUBLIC_HOST,
      workflows: await listedWorkflows(),
      steps: await listedSteps(),
      concepts: roots.map((r) => ({ name: r.name, ...(r.description ? { description: r.description } : {}), pages: tree!.concepts.filter((x) => x.root === r.root).length })),
      types: s.types,
      apps: await listedApps(),
      // Listed whether or not its definition is public (decision 11).
      runnable: (await deps.runnable?.()) ?? [],
      ...(await (async () => {
        const sales = await deps.sales?.();
        return sales ? { sales } : {};
      })()),
    };
  };
  app.get("/public", async (c) => c.json(await listing()));

  // ── Apps ────────────────────────────────────────────────────────────────

  /** The base a share link is built on: the host's, else the request's origin. */
  const baseOf = (c: Context): string => deps.baseOf?.(c) ?? new URL(c.req.url).origin;
  const withLinks = (info: PublicAppInfo, c?: Context): PublicAppInfo => (c ? { ...info, ...publicAppLinks(baseOf(c), info.name) } : info);

  /** A linked box's page: its copy as fresh as `copyPeerPage` keeps it. */
  const freshCopy = async (name: string): Promise<void> => {
    const peer = (await surface.get()).apps.find((a) => a.name === name)?.peer;
    if (peer && deps.copyPeerPage) await deps.copyPeerPage(name, peer);
  };

  const listedApps = async (c?: Context): Promise<PublicAppInfo[]> => {
    if (!deps.apps) return [];
    const out: PublicAppInfo[] = [];
    const listed = (await surface.get()).apps;
    await Promise.all(listed.filter((a) => a.peer).map((a) => freshCopy(a.name)));
    for (const a of listed) {
      const info = await deps.apps.info(a.name).catch(() => null);
      if (info) out.push(withLinks(info, c));
    }
    return out;
  };

  app.get("/public/apps", async (c) => c.json(await listedApps(c)));

  // A custom domain's certificate (plans/public-surface.md §9): the proxy
  // in front asks before it fetches one for a name it was never configured
  // with (Caddy's on-demand TLS calls its `ask` URL with `?domain=<name>`
  // and goes on only on a 2xx). Yes for a host a public app lists, and for
  // nothing else: whoever points a name at this server gets no certificate.
  app.get("/public/domain", async (c) => {
    const host = (c.req.query("domain") ?? "").trim().toLowerCase();
    const name = appOfDomain(await surface.get(), host);
    if (!name) return c.json({ error: `no public app lists ${host || "that host"}` }, 404, { "cache-control": "no-store" });
    return c.json({ app: name }, 200, { "cache-control": "no-store" });
  });

  /** The app a name opens: its new name when it was renamed
   *  (src/apps/renamed.ts) or published to a team (src/apps/moves.ts), and for one out of the public view, the app that
   *  stands in for it (`standIn`: Tasks, the box's worker page). The
   *  answer's `name` is the app's own, which the visitor's host hosts. */
  const opened = async (asked: string): Promise<string> => {
    const now = renamedApp(asked);
    const name = deps.apps?.nameOf?.(now) ?? now;
    if (!deps.standIn || (await surface.get()).apps.some((a) => a.name === name)) return name;
    return (await deps.standIn(name).catch(() => null)) ?? name;
  };

  // The page itself: the document of the version the public view serves,
  // carrying the PUBLIC identity (it opens `POST /public/mcp` for this app
  // and nothing else) and `<meta name="strut-public-view">`, which the kit
  // reads as `useHost().public`. An app's old name (src/apps/renamed.ts),
  // or one an app stands in for (`opened`), answers for it, here and below.
  app.get("/public/apps/:name{.+}/document", async (c) => {
    const name = await opened(c.req.param("name"));
    if (!deps.apps || !(await surface.get()).apps.some((a) => a.name === name)) return notPublic(c, `app "${name}"`);
    await freshCopy(name);
    const doc = await deps.apps.document(name).catch(() => null);
    if (!doc) return notPublic(c, `app "${name}"`);
    deps.opened?.(name, c);
    // Its pictures by link (src/file-links.ts), from the server it came from.
    return c.body(withFileLinks(doc.html, baseOf(c)), 200, { ...(deps.documentHeaders?.("dist/index.html") ?? { "content-type": "text/html; charset=utf-8" }), "cache-control": "no-cache" });
  });

  app.get("/public/apps/:name{.+}", async (c) => {
    const name = await opened(c.req.param("name"));
    if (!deps.apps || !(await surface.get()).apps.some((a) => a.name === name)) return notPublic(c, `app "${name}"`);
    await freshCopy(name);
    const info = await deps.apps.info(name).catch(() => null);
    return info ? c.json(withLinks(info, c)) : notPublic(c, `app "${name}"`);
  });

  // ── Workflows ───────────────────────────────────────────────────────────

  app.get("/public/workflows", async (c) => c.json(searchWorkflows(await listedWorkflows(), c.req.query("q") ?? "")));

  app.get("/public/workflows/:name", async (c) => {
    const got = await publicWorkflow(c);
    if (got instanceof Response) return got;
    const { meta, name, w } = got;
    return c.json({
      name,
      active: meta.active,
      ...(meta.category ? { category: meta.category } : {}),
      runs: !!w.runs,
      versions: Object.fromEntries(Object.entries(meta.versions).map(([v, info]) => [v, {
        createdAt: info.createdAt,
        ...(info.description ? { description: info.description } : {}),
        hash: info.hash,
        ...(info.source ? { source: info.source } : {}),
      }])),
    });
  });

  app.get("/public/workflows/:name/versions", async (c) => {
    const got = await publicWorkflow(c);
    if (got instanceof Response) return got;
    const versions = Object.entries(got.meta.versions)
      .map(([version, info]) => ({
        version,
        createdAt: info.createdAt,
        ...(info.description ? { description: info.description } : {}),
        ...(info.source ? { source: info.source } : {}),
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return c.json({ active: got.meta.active, versions });
  });

  app.get("/public/workflows/:name/flow", async (c) => {
    const got = await publicWorkflow(c);
    if (got instanceof Response) return got;
    const version = c.req.query("version");
    try {
      const flow = version ? await workspace.getWorkflowVersion(got.name, version) : await workspace.getWorkflow(got.name);
      return c.json({
        name: flow.name,
        steps: flow.steps,
        ...(flow.inputBlock != null ? { input: flow.inputBlock } : {}),
        ...(flow.params != null ? { params: flow.params } : {}),
        ...(flow.sealed ? { sealed: true } : {}),
        ...(flow.peer ? { peer: flow.peer } : {}),
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  // ── Runs (only a workflow whose runs are public) ────────────────────────

  app.get("/public/workflows/:name/runs", async (c) => {
    const got = await publicWorkflow(c);
    if (got instanceof Response) return got;
    if (!got.w.runs) return notPublic(c, `the runs of "${got.name}"`);
    const page = runsPage(await store.listRuns(got.name), { limit: c.req.query("limit"), before: c.req.query("before") });
    const runs = await Promise.all(page.map(async (runId) => {
      const summary = await store.getRunSummary(got.name, runId);
      if (!summary) return { runId, workflow: got.name, status: deps.liveStatus(got.name, runId) };
      return blankSecrets(publicSummary(summary), runSecrets(await store.getRunEvents(got.name, runId), deps.registry()));
    }));
    return c.json(runs);
  });

  app.get("/public/workflows/:name/runs/:runId", async (c) => {
    const got = await publicRun(c);
    if (got instanceof Response) return got;
    if (got.launcher) return launcherView(c, got);
    // Anyone but its launcher reads a secret a step made blanked (src/run-secrets.ts).
    const secrets = runSecrets(got.events, deps.registry());
    const summary = await store.getRunSummary(got.name, got.runId);
    if (summary) return c.json(blankSecrets(publicSummary(summary), secrets));
    const partial = summarizeFromEvents(got.name, got.runId, got.events, deps.liveStatus(got.name, got.runId));
    return partial ? c.json(blankSecrets(publicSummary(partial as unknown as Record<string, unknown>), secrets)) : c.json({ error: `no run "${got.runId}"` }, 404);
  });

  /** The launcher's view (plans/paid-runs.md §3): the run's status, input,
   *  output, error, what it spent and its declared artifacts with links
   *  here — and, once it ended and was charged, `charged`, in dollars, as
   *  the ledger recorded it. A free run is charged nothing: `charged: 0`,
   *  its cost (`totals.cost`) the seller's. `waitS` holds while it is in
   *  flight (at most 55 s). With `results: "run"`, the summary as a public
   *  run shows it. */
  const launcherBody = async (name: string, runId: string, open: OpenRun["open"], waitS: number): Promise<Record<string, unknown>> => {
    const runs = deps.launches!.runs;
    const deadline = Date.now() + 1000 * Math.min(PUBLIC_RUN_WAIT_MAX_S, Number.isFinite(waitS) && waitS > 0 ? waitS : 0);
    // A run that waits for a person (plans/visitor-tasks.md §4) has a
    // summary and is not over: it reads as `waiting`, never as ended.
    const over = (s: { status?: unknown } | null | undefined): boolean => !!s && s.status !== "waiting";
    let summary = await store.getRunSummary(name, runId);
    while (!over(summary) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      summary = await store.getRunSummary(name, runId);
    }
    // Ended: its charge follows at once, unless the ledger refuses it for a
    // while (it is tried again) — then the run reads as ended with its charge
    // pending, never as a run still going.
    const chargeBy = Math.min(deadline, Date.now() + LAUNCHER_CHARGE_WAIT_MS);
    while (over(summary) && runs.pending(name, runId) && Date.now() < chargeBy) await new Promise((r) => setTimeout(r, 100));
    const ended = over(summary) && !runs.pending(name, runId);
    const chargePending = over(summary) && !ended;
    const charged = ended ? await runs.charged(name, runId).catch(() => undefined) : undefined;
    let base: Record<string, unknown>;
    if (summary) base = { ...summary };
    else {
      const events = await store.getRunEvents(name, runId);
      const partial = summarizeFromEvents(name, runId, events, deps.liveStatus(name, runId));
      base = partial ? { ...(partial as unknown as Record<string, unknown>) } : { runId, workflow: name, status: deps.liveStatus(name, runId) };
    }
    const shown = open === "all" ? publicSummary(base) : outputOnly(base);
    const artifacts = launcherArtifacts(name, runId, summary?.output);
    return {
      ...shown,
      ...(artifacts ? { artifacts } : {}),
      // What the run was charged, from the ledger: a free run nothing.
      ...(ended ? { charged: microsToUsd(charged ?? 0) } : {}),
      ...(chargePending ? { charge_pending: true } : {}),
    };
  };
  const launcherView = async (c: Context, got: OpenRun) => c.json(await launcherBody(got.name, got.runId, got.open, Number(c.req.query("wait") ?? 0)));

  /** A launcher's run, read by its token alone (an agent's `get_run`). */
  const runByToken: PublicDoors["run"] = async ({ name, runId, token, wait }) => {
    const missing = { status: 404, body: { error: `no run "${runId}" of "${name}" for that token` } };
    if (!deps.launches || !runId || /[/\\]|\.\./.test(runId) || !isPublicRunToken(name, runId, token)) return missing;
    const start = (await store.getRunEvents(name, runId)).find((e) => e.type === "run.start");
    if (start ? start.origin !== "public" : !deps.launches.runs.pending(name, runId)) return missing;
    const all = (await surface.workflow(name))?.runs || (await surface.runnable("workflow", name))?.results === "run";
    return { status: 200, body: await launcherBody(name, runId, all ? "all" : "output", wait ?? 0) };
  };

  app.get("/public/workflows/:name/runs/:runId/events", async (c) => {
    const got = await wholeRun(c);
    if (got instanceof Response) return got;
    const events = got.events.map((e: RunEvent) => publicEvent(e, (path) => publicTranscriptUrl(got.name, got.runId, path)));
    return c.json(got.launcher ? events : blankSecrets(events, runSecrets(got.events, deps.registry())));
  });

  // One agent session by step path. Never `?full=1`: a thread's earlier
  // turns may be another run's, of another workflow.
  app.get("/public/workflows/:name/runs/:runId/transcripts/:path{.+}", async (c) => {
    const got = await wholeRun(c);
    if (got instanceof Response) return got;
    const path = c.req.param("path");
    const end = got.events.filter((e) => e.type === "step.end" && e.path === path && e.messages).pop();
    if (!end) return c.json({ error: `No transcript at "${path}" in run "${got.runId}"` }, 404);
    return c.json(got.launcher ? end.messages : blankSecrets(end.messages, runSecrets(got.events, deps.registry())));
  });

  // The run's own files (its artifacts directory). A job run's files live in
  // the job's directory, which other runs share: not public in v1.
  // A launcher shown the output alone reads the files the run's output
  // declares (`artifacts[].path`, `render`) and no other.
  app.get("/public/workflows/:name/runs/:runId/files", async (c) => {
    const got = await publicRun(c);
    if (got instanceof Response) return got;
    if (!deps.artifacts) return c.json({ runId: got.runId, files: [] });
    try {
      const files = await deps.artifacts.list(got.runId);
      if (got.open === "all") return c.json({ runId: got.runId, files });
      const declared = await declaredFiles(got);
      return c.json({ runId: got.runId, files: files.filter((f) => declared.has(f)) });
    } catch {
      return c.json({ runId: got.runId, files: [] });
    }
  });

  app.get("/public/workflows/:name/runs/:runId/files/:path{.+}", async (c) => {
    const got = await publicRun(c);
    if (got instanceof Response) return got;
    const relPath = c.req.param("path");
    if (!deps.artifacts) return c.json({ error: `file not found: ${relPath}` }, 404);
    if (got.open === "output" && !(await declaredFiles(got)).has(relPath)) return c.json({ error: `file not found: ${relPath}` }, 404);
    try {
      const bytes = await deps.artifacts.read(got.runId, relPath);
      return c.body(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, 200, deps.fileHeaders(relPath));
    } catch (err: any) {
      if (err?.code === "ENOENT" || err?.code === "EISDIR") return c.json({ error: `file not found: ${relPath}` }, 404);
      // In the bucket, which did not give it back: its name is not a visitor's to read.
      if (err instanceof RunArchiveError) return c.json({ error: "this file cannot be read just now" }, 503);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  // A file link (auth.ts `fileLink`, src/file-links.ts): the one file of a
  // run its token opens, until it runs out, with no key and no sign-in — a
  // worker's page photo in their page's `<img>`. Kept by the phone until the
  // link runs out. `?size=small`: a picture's small copy.
  app.get(`${FILE_LINK_PREFIX}*`, async (c) => {
    const linked = fileLinkOf(c);
    if (!linked || !deps.artifacts) return c.json({ error: "this link opens no file: it may have run out" }, 404);
    let bytes: Uint8Array;
    try {
      bytes = await deps.artifacts.read(linked.runId, linked.path);
    } catch (err: any) {
      if (err?.code === "ENOENT" || err?.code === "EISDIR") return c.json({ error: "that file is no longer there" }, 404);
      if (err instanceof RunArchiveError) return c.json({ error: "this file cannot be read just now" }, 503);
      return c.json({ error: "that file cannot be read" }, 400);
    }
    const left = Math.max(0, Number(c.req.query("u")) - Math.floor(Date.now() / 1000));
    const kept = { "cache-control": `private, max-age=${left}` };
    const small = c.req.query("size") === "small" ? await smallPicture(bytes) : null;
    if (small) return c.body(new Uint8Array(small), 200, { ...deps.fileHeaders("small.jpg"), ...kept });
    return c.body(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer, 200, { ...deps.fileHeaders(linked.path), ...kept });
  });

  // ── Launching (plans/paid-runs.md §3) ───────────────────────────────────

  // A launch, in order, each step answering before the next costs anything:
  // the per-address budget, the item (404 when nobody made it runnable),
  // the drain, the body, the caps (src/public-runs.ts), the price, then the
  // run. ONE function for both doors: this route, and a visitor's app page
  // (`run/launch` through `POST /public/mcp`, plans/paid-runs.md §10), which
  // shares the address's budget.
  const launchLimit = deps.launches?.perMinute ?? PUBLIC_LAUNCHES_PER_MINUTE;
  const launchCounts = new Map<string, { minute: number; n: number }>();
  const overLaunchBudget = (who: string): boolean => {
    const minute = Math.floor(Date.now() / 60_000);
    const at = launchCounts.get(who);
    if (!at || at.minute !== minute) {
      if (launchCounts.size > 10_000) for (const [k, v] of launchCounts) if (v.minute !== minute) launchCounts.delete(k);
      launchCounts.set(who, { minute, n: 1 });
      return false;
    }
    return ++at.n > launchLimit;
  };
  /** A credit refusal as an outcome: the route's `creditRefusal`, as data. */
  const refusalOutcome = (r: Pick<CreditRefusal, "status" | "code" | "error" | "retryAfter">): PublicLaunchOutcome => {
    const headers: Record<string, string> = {};
    if (r.retryAfter !== undefined) headers["retry-after"] = String(r.retryAfter);
    if (r.status === 401) headers["www-authenticate"] = `L402 error="${r.code}"`;
    return { status: r.status, body: { error: r.error, code: r.code }, headers };
  };

  /** One launch; the key a `defaultKey` made rides back on the outcome. */
  const launch = async (r: PublicLaunchRequest): Promise<PublicLaunchOutcome> => {
    let made: string | undefined;
    const out = await launchOnce(r.defaultKey ? { ...r, defaultKey: (input) => (made = r.defaultKey!(input)) } : r);
    return made ? { ...out, key: made.slice(0, PUBLIC_RUN_KEY_MAX) } : out;
  };
  const launchOnce = async (r: PublicLaunchRequest): Promise<PublicLaunchOutcome> => {
    const launches = deps.launches;
    const { name, who } = r;
    const refuse = (status: PublicLaunchOutcome["status"], error: string, headers?: Record<string, string>): PublicLaunchOutcome => ({ status, body: { error }, ...(headers ? { headers } : {}) });
    if (!r.pass && overLaunchBudget(who)) {
      return { status: 429, body: { ...budgetRefusal("address.launches", `too many launches: ${launchLimit} a minute`) }, headers: { "retry-after": "60" } };
    }
    const item = launches ? await surface.runnable("workflow", name) : undefined;
    const flow = item ? await workspace.getWorkflow(name).catch(() => null) : null;
    if (!launches || !item || !flow || flow.sealed) return refuse(404, `workflow "${name}" is not open to anyone to run on this strut server`);
    const draining = launches.draining();
    if (draining) return refuse(503, draining, { "retry-after": "60" });

    // The body: `input` and `key`, validated against the `input:` block, and
    // files only where the item takes them (`attachments: true`, the chat's
    // caps, `PUBLIC_RUN_FILES_MAX_BYTES` together, inline or sent in parts).
    // Nothing a stranger sends picks the version, the knobs, a job or
    // a callback.
    const takesFiles = item.kind === "workflow" && item.attachments === true;
    const read = await r.readBody(takesFiles ? PUBLIC_RUN_FILES_BODY_MAX_BYTES : PUBLIC_RUN_BODY_MAX_BYTES);
    if ("refused" in read) return read.refused;
    const body = read.body as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) return refuse(400, "the body is a JSON object: { input?, key? }");
    const { attachments: sentFiles, ...fields } = body;
    if (Buffer.byteLength(JSON.stringify(fields)) > PUBLIC_RUN_BODY_MAX_BYTES) return refuse(413, `the body is over ${PUBLIC_RUN_BODY_MAX_BYTES / 1024} KB`);
    if (sentFiles !== undefined && !takesFiles) return refuse(400, `workflow "${name}" takes no files from a public launch — drop attachments (its owner turns them on with attachments: true on its runnable entry)`);
    const extra = Object.keys(fields).filter((k) => k !== "input" && k !== "key");
    if (extra.length) return refuse(400, `a public launch runs the workflow as published and takes { input, key${takesFiles ? ", attachments" : ""} } alone — drop ${extra.join(", ")}`);
    let files: Attachment[] = [];
    try {
      files = parseAttachments(sentFiles, PUBLIC_RUN_FILES_MAX_BYTES);
    } catch (err) {
      return refuse(400, `attachments: ${err instanceof Error ? err.message : String(err)}`);
    }
    const sentKey = body["key"];
    if (sentKey !== undefined && (typeof sentKey !== "string" || !sentKey || sentKey.length > PUBLIC_RUN_KEY_MAX)) return refuse(400, `key is a string of 1 to ${PUBLIC_RUN_KEY_MAX} characters`);
    if (flow.inputBlock == null) return refuse(409, `workflow "${name}" no longer declares an input: block, so a stranger's input cannot be checked`);
    const parsed = flow.input.safeParse(body["input"] ?? {});
    if (!parsed.success) return refuse(400, `input: ${parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`);
    // A priced launch with no key of its own gets the caller's default, made
    // from the parsed input: the credit token scopes it. A free one never:
    // its callers share an address (a hosted agent's vendor), and two of them
    // must not join each other's run.
    const defaulted = sentKey === undefined && r.defaultKey && isPriced(item) ? r.defaultKey(parsed.data).slice(0, PUBLIC_RUN_KEY_MAX) : undefined;
    const key: unknown = sentKey ?? defaulted;
    const disabled = await launches.disabled(name);
    if (disabled) return refuse(409, disabled);

    // The LAUNCHER's budget (plans/visitor-tasks.md §3): an item that names
    // a field of its input as one runs under that many dollars, at most its
    // own cap — so what is set aside, and the invoice, follow the launch.
    let sized = item;
    if (item.budget !== undefined) {
      const b = (parsed.data as Record<string, unknown> | null | undefined)?.[item.budget];
      if (typeof b !== "number" || !Number.isFinite(b) || b <= 0) return refuse(400, `input: ${item.budget}: this run's budget in dollars, a number above 0`);
      if (item.capUsd !== undefined && b > item.capUsd) return refuse(400, `input: ${item.budget}: at most ${item.capUsd} (dollars) a run of "${name}"`);
      sized = { ...item, capUsd: b };
    }

    // A priced item's credit token (§4.3 steps 1 to 3), read before the
    // caps: what it may be used for is known without the wallet, and its id
    // scopes the `key` — the same token and key are the same run.
    const priced = isPriced(item);
    const reserve = priced ? runnableReserve(sized) : 0;
    const credit = deps.credit;
    let presented: VerifiedToken | undefined;
    let expired = false;
    if (priced) {
      if (!credit) return refuse(503, `workflow "${name}" is priced, and this strut server sells no credit`, { "retry-after": "60" });
      const auth = parseAuthorization(r.authorization);
      if (auth) {
        const v = await credit.verify(auth);
        if (!v.ok) return refusalOutcome(v);
        presented = v.token;
        const why = tokenRefusal(presented, { now: Date.now(), item, reserve });
        if (why === "not_this_item") return { status: 403, body: { error: `token_not_for_this: the token's holder limited it to other items than workflow "${name}"`, code: "token_not_for_this" } };
        if (why === "over_max_charge") {
          return { status: 403, body: { error: `token_over_max_charge: a run of "${name}" needs $${microsToUsd(reserve)} set aside, above what the token's holder allowed one run`, code: "token_over_max_charge" } };
        }
        expired = why === "expired";
      }
    }

    // The caps. A `key` this caller sent for a run still in flight returns
    // that run, before any cap counts it twice: the caller is the credit
    // token on a paid launch, else the request's own scope (the visit, for
    // a visitor's page), else the address.
    const admitted = await launches.runs.admit(sized, {
      ...(await launches.workflowCap(name).then((cap) => (cap !== undefined ? { workflowCapUsd: cap } : {}))),
      ...(typeof key === "string" ? { key, scope: presented ? `token:${presented.tokenId}` : (r.scope ?? (r.actor ? `actor:${r.actor}` : who)) } : {}),
    });
    if (admitted.ok === "existing") return { status: 202, body: { runId: admitted.runId, token: publicRunToken(name, admitted.runId), existing: true } };
    if (!admitted.ok) {
      return { status: admitted.status, body: { error: admitted.error, ...(admitted.budget ? { budget: admitted.budget } : {}) }, headers: { "retry-after": String(admitted.retryAfter) } };
    }

    // The price (§3 step 4, §4, §5). No token, or one that cannot cover the
    // reserve, is a 402: a new macaroon and an invoice for what is missing
    // — the shortfall when the presented token's credit carries to the new
    // one (§4.5), the whole reserve otherwise. A good token has the reserve
    // set aside under this run's id.
    if (priced) {
      const pay = async (usd: Micros, o: { carry?: string; remaining?: Micros; reason?: string } = {}): Promise<PublicLaunchOutcome> => {
        admitted.release();
        const ch = await credit!.challenge({ usd, description: `${name}: credit for one run`, address: who, ...o });
        if (!ch.ok) return refusalOutcome(ch);
        return { status: 402, body: ch.body as unknown as Record<string, unknown>, headers: { "www-authenticate": ch.header } };
      };
      if (!presented) return pay(reserve);
      if (expired) return pay(reserve, { reason: "expired" });
      const used = await credit!.use(presented);
      if (!used.ok) {
        admitted.release();
        return refusalOutcome(used);
      }
      let held;
      try {
        held = await admitted.hold({ token: presented.tokenId, price: priceOf(item), reserve, ...(typeof key === "string" ? { key } : {}) });
      } catch (err) {
        console.error(`[public-runs] setting aside the reserve of ${name}/${admitted.runId} failed:`, err);
        return refuse(503, "this server cannot set credit aside just now — try again shortly", { "retry-after": "30" });
      }
      if (!held.ok) {
        // Only a token no holder narrowed is carried from (§4.5): a
        // narrowed one's top-up starts a balance of its own.
        if (held.reason === "short") {
          const carries = !presented.narrowed;
          return pay(carries ? reserve - held.free : reserve, { remaining: held.free, reason: "short", ...(carries ? { carry: presented.tokenId } : {}) });
        }
        if (held.reason === "expired" || held.reason === "closed") return pay(reserve, { reason: "expired" });
        if (held.reason === "carried") return pay(reserve, { reason: "replaced" });
        return refusalOutcome({ status: 401, code: "invalid_token", error: "invalid_token: this server's ledger does not know the token" });
      }
      // The same token and key as an earlier launch: that run, nothing more set aside.
      if (held.runId !== admitted.runId) return { status: 202, body: { runId: held.runId, token: publicRunToken(name, held.runId), existing: true } };
    }
    try {
      launches.launch(flow, body["input"] ?? {}, {
        runId: admitted.runId,
        ...(admitted.capUsd !== undefined ? { maxCostUsd: admitted.capUsd } : {}),
        ...(presented ? { credit: presented.tokenId } : {}),
        ...(r.visitor ? { visitor: r.visitor } : {}),
        ...(r.app || r.pass || r.notUse ? { via: { ...(r.app ? { app: r.app } : {}), ...(r.pass || r.notUse ? { test: true as const } : {}) } } : {}),
        ...(r.actor ? { actor: r.actor } : {}),
        ...(files.length ? { attachments: files } : {}),
      });
    } catch (err) {
      admitted.release();
      return refuse(503, err instanceof Error ? err.message : String(err), { "retry-after": "60" });
    }
    const brief = presented ? await credit!.view(presented.tokenId, { entries: false }).catch(() => undefined) : undefined;
    return {
      status: 202,
      body: {
        runId: admitted.runId,
        token: publicRunToken(name, admitted.runId),
        ...(brief
          ? { credit: { held_usd: microsToUsd(reserve), remaining_usd: brief.remaining_usd, remaining_sats: brief.remaining_sats, expires: brief.expires } }
          : {}),
      },
    };
  };

  app.post("/public/workflows/:name/run", async (c) => {
    // Who the run is for, when the caller signed in here (plans/app-repos.md
    // §5): their session as `x-strut-visitor` (beside a credit token in
    // `Authorization`) or as `Authorization: Bearer`. A visitor token sent
    // that does not hold — expired, or another server's — is refused, never
    // run as nobody: the caller meant to be someone, and signs in again.
    const signedIn = visitorOf(c)?.actor;
    if (!signedIn && c.req.header(VISITOR_HEADER)) {
      return c.json(
        { error: `visitor_session: the ${VISITOR_HEADER} token is not a session of this strut server (expired, or another server's) — sign in again (GET /visitors/challenge, POST /visitors/session)`, code: "visitor_session" },
        401,
      );
    }
    const out = await launch({
      name: c.req.param("name"),
      who: visitorAddress(c),
      pass: deps.passes?.(c) === true,
      ...(signedIn ? { actor: signedIn } : {}),
      authorization: c.req.header("authorization"),
      // Read only once the cheaper refusals have answered.
      readBody: (max) => readJsonBody(c, max),
    });
    return c.json(out.body, out.status, out.headers);
  });

  // The launcher's cancel: that run's tree, with its run token.
  app.post("/public/workflows/:name/runs/:runId/cancel", async (c) => {
    const { name, runId } = c.req.param();
    const launches = deps.launches;
    const token = presentedRunToken(c);
    if (!launches || token === undefined || !isPublicRunToken(name, runId, token)) return c.json({ error: `no run "${runId}" of "${name}"` }, 404);
    const start = (await store.getRunEvents(name, runId)).find((e) => e.type === "run.start");
    if (start ? start.origin !== "public" : !launches.runs.pending(name, runId)) return c.json({ error: `no run "${runId}" of "${name}"` }, 404);
    const { status, body } = await launches.cancel(name, runId);
    return c.json(body, status);
  });

  // ── A tool's call (plans/paid-runs.md §3's table, §6; work item 6) ──────

  // `{ config }` → 200 `{ output, credit? }`. The per-address budget (the
  // tools' own) and the drain, then the body here; the rest — the item, the
  // config against the step's schema, the token, the caps, the 402, the
  // reserve, the call and its charge — is src/public-tools.ts's, which an
  // MCP door calls the same way.
  const callLimit = PUBLIC_TOOL_CALLS_PER_MINUTE;
  const callCounts = new Map<string, { minute: number; n: number }>();
  const overCallBudget = (who: string): boolean => {
    const minute = Math.floor(Date.now() / 60_000);
    const at = callCounts.get(who);
    if (!at || at.minute !== minute) {
      if (callCounts.size > 10_000) for (const [k, v] of callCounts) if (v.minute !== minute) callCounts.delete(k);
      callCounts.set(who, { minute, n: 1 });
      return false;
    }
    return ++at.n > callLimit;
  };
  /** A JSON body of at most `max` bytes (256 KB unless a launch's item
   *  takes files), read from the request, or the refusal. */
  const readJsonBody = async (c: Context, max = PUBLIC_RUN_BODY_MAX_BYTES): Promise<{ body: unknown } | { refused: PublicLaunchOutcome }> => {
    const length = Number(c.req.header("content-length") ?? 0);
    const tooBig = { refused: { status: 413 as const, body: { error: `the body is over ${Math.floor(max / 1024)} KB` } } };
    if (length > max) return tooBig;
    const raw = await c.req.text();
    if (Buffer.byteLength(raw) > max) return tooBig;
    try {
      return { body: raw.trim() ? (JSON.parse(raw) as unknown) : {} };
    } catch {
      return { refused: { status: 400 as const, body: { error: "the body is not JSON" } } };
    }
  };
  const callTool: PublicDoors["call"] = async (r) => {
    const tools = deps.tools;
    const { type, who } = r;
    if (!r.pass && overCallBudget(who)) {
      return { status: 429, body: { ...budgetRefusal("address.calls", `too many calls: ${callLimit} a minute`) }, headers: { "retry-after": "60" } };
    }
    if (!tools) return { status: 404, body: { error: `step "${type}" is not open to anyone to call on this strut server` } };
    const draining = tools.draining();
    if (draining) return { status: 503, body: { error: draining }, headers: { "retry-after": "60" } };
    const read = await r.readBody();
    if ("refused" in read) return read.refused;
    const body = read.body as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)) return { status: 400, body: { error: "the body is a JSON object: { config }" } };
    if (Buffer.byteLength(JSON.stringify(body)) > PUBLIC_RUN_BODY_MAX_BYTES) return { status: 413, body: { error: `the body is over ${PUBLIC_RUN_BODY_MAX_BYTES / 1024} KB` } };
    const extra = Object.keys(body).filter((k) => k !== "config");
    if (extra.length) return { status: 400, body: { error: `a public call takes { config } alone — drop ${extra.join(", ")}` } };
    const presented = parseAuthorization(r.authorization);
    const a = await tools.call({ type, config: body["config"], ...(presented ? { presented } : {}), address: who, ...(r.pass ? { pass: true } : {}) });
    return { status: a.status, body: a.body as unknown as Record<string, unknown>, ...(a.headers ? { headers: a.headers } : {}) };
  };
  app.post("/public/steps/:type{.+}/run", async (c) => {
    const a = await callTool({ type: c.req.param("type"), who: visitorAddress(c), pass: deps.passes?.(c) === true, authorization: c.req.header("authorization"), readBody: () => readJsonBody(c) });
    return c.json(a.body, a.status as 200, a.headers);
  });

  // ── Credit (plans/paid-runs.md §3's table, §4) ──────────────────────────

  /** What a credit token holds: paid, spent, set aside, remaining in dollars
   *  and in sats at its own rate, its end, the newest 50 entries. The token
   *  as `Authorization: L402 <macaroon>:<preimage>`; a token never used
   *  before is used here (the wallet asked once). */
  /** A credit refusal as an answer: `creditRefusal`, as data. */
  const refusalAnswer = (r: Pick<CreditRefusal, "status" | "code" | "error" | "retryAfter">): PublicAnswer => {
    const headers: Record<string, string> = {};
    if (r.retryAfter !== undefined) headers["retry-after"] = String(r.retryAfter);
    if (r.status === 401) headers["www-authenticate"] = `L402 error="${r.code}"`;
    return { status: r.status, body: { error: r.error, code: r.code }, headers };
  };
  const creditView: PublicDoors["credit"] = async ({ authorization }) => {
    if (!deps.credit || !(await deps.credit.selling())) return { status: 404, body: { error: "this strut server has sold no credit" } };
    const auth = parseAuthorization(authorization);
    if (!auth) return refusalAnswer({ status: 401, code: "invalid_token", error: "invalid_token: present the token as Authorization: L402 <macaroon>:<preimage>" });
    const used = await deps.credit.check(auth);
    if (!used.ok) return refusalAnswer(used);
    const view = await deps.credit.view(used.token.tokenId);
    if (!view) return { status: 404, body: { error: "no such token" } };
    return { status: 200, body: { ...(view as unknown as Record<string, unknown>), runs: await creditRuns(view.entries) } };
  };
  /** The runs and calls a token paid for, from its newest entries — what a
   *  caller whose answer was lost reads to find the run it launched (and its
   *  run token) before it launches again (plans/paid-runs.md §10). */
  const creditRuns = async (entries: Array<Record<string, unknown>>): Promise<Array<Record<string, unknown>>> => {
    const byRun = new Map<string, Record<string, unknown>>();
    for (const e of [...entries].reverse()) {
      const subject = typeof e["subject"] === "string" ? e["subject"] : "";
      const runId = typeof e["runId"] === "string" ? e["runId"] : "";
      const m = /^(workflow|step):(.+)$/.exec(subject);
      if (!m || !runId || (e["kind"] !== "hold" && e["kind"] !== "charge")) continue;
      const cur = byRun.get(runId) ?? { kind: m[1], name: m[2], runId, at: e["at"] };
      if (e["kind"] === "hold") cur["held_usd"] = Math.abs(Number(e["usd"] ?? 0));
      else {
        cur["charged_usd"] = Math.abs(Number(e["usd"] ?? 0));
        if (e["outcome"]) cur["outcome"] = e["outcome"];
      }
      byRun.set(runId, cur);
    }
    const out: Array<Record<string, unknown>> = [];
    for (const r of [...byRun.values()].reverse()) {
      const name = String(r["name"]);
      const runId = String(r["runId"]);
      if (r["kind"] === "workflow") {
        const summary = await store.getRunSummary(name, runId).catch(() => null);
        const charged = r["charged_usd"] !== undefined;
        out.push({
          ...r,
          status: summary?.status ?? deps.liveStatus(name, runId),
          ...(summary && summary.status !== "waiting" && !charged ? { charge_pending: true } : {}),
          token: publicRunToken(name, runId),
          url: `/public/workflows/${enc(name)}/runs/${enc(runId)}`,
        });
      } else {
        out.push({ ...r, status: r["charged_usd"] !== undefined ? String(r["outcome"] ?? "answered") : "running, or answered and not yet charged" });
      }
    }
    return out;
  };
  app.get("/public/credit", async (c) => {
    const a = await creditView({ authorization: c.req.header("authorization") });
    return c.json(a.body, a.status as 200, a.headers);
  });

  /** A challenge for more credit than one run's reserve: `{ usd }` or
   *  `{ sats }`. Presenting a token no holder narrowed carries its free
   *  credit to the new one (§4.5). Answers 402, like any challenge. */
  app.post("/public/credit", async (c) => {
    const credit = deps.credit;
    if (!credit || !(await surface.get()).runnable.some(isPriced)) return c.json({ error: "this strut server sells nothing to run" }, 404);
    const raw = await c.req.text();
    if (Buffer.byteLength(raw) > 4096) return c.json({ error: "the body is over 4 KB" }, 413);
    let body: Record<string, unknown>;
    try {
      body = raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return c.json({ error: "the body is not JSON" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "the body is { usd } or { sats }" }, 400);
    const keys = Object.keys(body);
    if (keys.length !== 1 || (keys[0] !== "usd" && keys[0] !== "sats")) return c.json({ error: "the body is { usd } or { sats }, one of them" }, 400);
    const usd = body["usd"];
    const sats = body["sats"];
    if (usd !== undefined && (typeof usd !== "number" || !Number.isFinite(usd) || usd < CREDIT_PURCHASE_MIN_USD || usd > CREDIT_PURCHASE_MAX_USD)) {
      return c.json({ error: `usd is a number of dollars from ${CREDIT_PURCHASE_MIN_USD} to ${CREDIT_PURCHASE_MAX_USD}` }, 400);
    }
    if (sats !== undefined && (typeof sats !== "number" || !Number.isSafeInteger(sats) || sats < 1)) return c.json({ error: "sats is a whole number above 0" }, 400);
    let carry: string | undefined;
    let remaining: Micros | undefined;
    const auth = parseAuthorization(c.req.header("authorization"));
    if (auth) {
      const used = await credit.check(auth);
      if (!used.ok) return creditRefusal(c, used);
      const view = await credit.view(used.token.tokenId, { entries: false });
      if (!used.token.narrowed && view && !view.expired && !view.replaced) {
        carry = used.token.tokenId;
        remaining = usdToMicros(view.remaining_usd);
      }
    }
    const ch = await credit.challenge({
      ...(usd !== undefined ? { usd: usdToMicros(usd as number) } : { sats: sats as number }),
      description: "credit on this strut server",
      address: visitorAddress(c),
      ...(carry ? { carry } : {}),
      ...(remaining !== undefined ? { remaining } : {}),
    });
    if (!ch.ok) return creditRefusal(c, ch);
    return c.json(ch.body, 402, { "www-authenticate": ch.header });
  });

  /** A payer with no preimage (§4.4): the macaroon alone, as `{ macaroon }`
   *  or `Authorization: L402 <macaroon>`. `pending`, `expired`, or
   *  `settled` with the preimage and the whole credential. */
  const claimCredit: PublicDoors["claim"] = async ({ macaroon, who }) => {
    if (!deps.credit || !(await deps.credit.selling())) return { status: 404, body: { error: "this strut server has sold no credit" } };
    const got = await deps.credit.claim({ macaroon }, who);
    if (!got.ok) return refusalAnswer(got);
    const { ok: _ok, ...out } = got;
    return { status: 200, body: out };
  };
  app.post("/public/credit/claim", async (c) => {
    if (!deps.credit || !(await deps.credit.selling())) return c.json({ error: "this strut server has sold no credit" }, 404);
    let macaroon = parseAuthorization(c.req.header("authorization"))?.macaroon;
    if (!macaroon) {
      const raw = await c.req.text();
      if (Buffer.byteLength(raw) > 16 * 1024) return c.json({ error: "the body is over 16 KB" }, 413);
      try {
        const body = raw.trim() ? (JSON.parse(raw) as { macaroon?: unknown }) : {};
        if (typeof body?.macaroon === "string") macaroon = body.macaroon;
      } catch {
        return c.json({ error: "the body is not JSON" }, 400);
      }
    }
    if (!macaroon) return c.json({ error: "the body is { macaroon }" }, 400);
    const a = await claimCredit({ macaroon, who: visitorAddress(c) });
    return c.json(a.body, a.status as 200, a.headers);
  });

  // After the run routes: a version's YAML, the catch-all.
  app.get("/public/workflows/:name/:version", async (c) => {
    const got = await publicWorkflow(c);
    if (got instanceof Response) return got;
    const version = c.req.param("version");
    try {
      return c.text(await workspace.getWorkflowSource(got.name, version), 200, { "content-type": "text/yaml" });
    } catch {
      return c.json({ error: `Version "${version}" of workflow "${got.name}" not found` }, 404);
    }
  });

  // ── Steps ───────────────────────────────────────────────────────────────

  app.get("/public/steps", async (c) => c.json(await listedSteps()));

  /** The step when it is public, else the 404 to answer. */
  const publicStep = async (c: Context) => {
    const type = c.req.param("type") ?? "";
    if (!(await surface.step(type))) return notPublic(c, `step "${type}"`);
    return { type };
  };

  // What the step IS: description, effect, the secrets it names, its input
  // and output fields.
  app.get("/public/steps/:type{.+}/schema", async (c) => {
    const got = await publicStep(c);
    if (got instanceof Response) return got;
    const def = (await resolveStep(deps.registry(), got.type).catch(() => null))?.def;
    if (!def) return c.json({ error: `Step type "${got.type}" not found` }, 404);
    return c.json({
      type: got.type,
      ...(def.description ? { description: def.description } : {}),
      ...(def.effect === "read" || def.effect === "write" ? { effect: def.effect } : {}),
      ...(Array.isArray(def.secrets) ? { secrets: def.secrets } : {}),
      fields: zodToFields(def.input),
      output: zodToFields(def.output),
    });
  });

  // Its source, with the helpers its relative imports reach (ruled).
  app.get("/public/steps/:type{.+}/source", async (c) => {
    const got = await publicStep(c);
    if (got instanceof Response) return got;
    const def = deps.registry()[got.type];
    const found = def?.source ? { code: def.source, origin: "registry" } : await workspace.getStepSource(got.type);
    if (!found) return c.json({ type: got.type, source: null, origin: null, helpers: [] });
    const helpers = await stepHelpers(got.type, found.code, async (name) => (await workspace.getStepSource(name).catch(() => null))?.code ?? null);
    return c.json({ type: got.type, source: found.code, origin: found.origin, helpers });
  });

  app.get("/public/steps/:type{.+}/versions", async (c) => {
    const got = await publicStep(c);
    if (got instanceof Response) return got;
    try {
      const { active, versions } = await workspace.listStepVersions(got.type);
      return c.json({ type: got.type, active, versions });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
    }
  });

  app.get("/public/steps/:type{.+}/version/:version", async (c) => {
    const got = await publicStep(c);
    if (got instanceof Response) return got;
    const version = c.req.param("version");
    try {
      return c.json({ type: got.type, version, source: await workspace.getStepVersionSource(got.type, version) });
    } catch {
      return c.json({ error: `Version "${version}" of step "${got.type}" not found` }, 404);
    }
  });

  // ── Concepts and the graph ──────────────────────────────────────────────

  // Every public tree, page by page: name, description, parent, root.
  app.get("/public/concepts", async (c) => {
    const q = (c.req.query("q") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const tree = await surface.conceptTree();
    const hit = (x: { name: string; description?: string }) => q.every((w) => x.name.toLowerCase().includes(w) || (x.description ?? "").toLowerCase().includes(w));
    return c.json({ concepts: tree.concepts.filter(hit).map(({ ref_id, ...rest }) => ({ ref_id, ...rest })) });
  });

  // One page: its properties (docs included), its children and its parent.
  app.get("/public/concepts/:name{.+}", async (c) => {
    const name = c.req.param("name");
    const tree = await surface.conceptTree();
    const page = tree.concepts.find((x) => x.name === name);
    const reader = surface.reader();
    if (!page || !reader) return notPublic(c, `Concept "${name}"`);
    const node = await reader.getNode(page.ref_id);
    if (!node) return notPublic(c, `Concept "${name}"`);
    const children = tree.concepts.filter((x) => x.parent === page.name && x.root === page.root);
    return c.json({
      ref_id: node.ref_id,
      name: page.name,
      properties: node.properties,
      ...(page.parent ? { parent: page.parent } : {}),
      root: page.root,
      children: children.map((x) => ({ name: x.name, ...(x.description ? { description: x.description } : {}) })),
    });
  });

  app.get("/public/graph/nodes/:ref_id", async (c) => {
    const reader = surface.reader();
    const ref_id = c.req.param("ref_id");
    const node = reader ? await reader.getNode(ref_id) : null;
    if (!node) return notPublic(c, `node "${ref_id}"`);
    return c.json({ ref_id: node.ref_id, node_type: node.node_type ?? null, name: node.name ?? null, title: node.title ?? null, properties: node.properties });
  });

  return { launch, call: callTool, run: runByToken, credit: creditView, claim: claimCredit, runnable: async () => (await deps.runnable?.()) ?? [], listing, overBudget: (who, pass) => (!pass && overRequestBudget(who) ? budgetRefusal("address.requests", `too many requests: ${limit} a minute`) : null) };
}
