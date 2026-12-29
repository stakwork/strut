// ── The app host's relay (plans/apps.md §7.3) ──────────────────────────────
// Strut's own UI is an MCP Apps host: an app's document (a file of its
// version, fetched by token and framed as the srcdoc of a sandboxed iframe
// — components/AppHost.tsx) talks to this page over ext-apps' bridge, and
// the page relays every `tools/call` to strut's MCP door AS IT IS — the
// MCP SDK's client over Streamable HTTP at `/mcp`, with the session cookie
// (or the key) and the `x-strut-ui: 1` header the UI sends on every call.
// Nothing here is hand-rolled: `AppBridge` + `PostMessageTransport` are
// ext-apps', `Client` + `StreamableHTTPClientTransport` the SDK's; the
// bridge forwards tool calls to a connected client by itself. What is
// strut's: `ui/message` goes to the builder chat, `ui/open-link` to the
// SPA's own navigation for a strut link and a new tab for anything else,
// a theme change to `host-context-changed`, and what a link opened the app
// with (`?input=`) to `ui/notifications/tool-input`. For a VISITOR's page
// (the public view) the relay also names the visit and PAYS for a priced
// launch (plans/paid-runs.md §10, ./visitor-pay): the one call it does not
// pass through as it is. A visitor's page of ANOTHER strut server (`from`,
// ./remote-app, specs/API.md §17.9) is the same with every request sent to
// that server, its purse and its visitor's session kept apart under that
// server's base, and its links read against that server. Either may sign
// the visitor in (./visitor-signin): in a native host's web view (Peel), as
// the person's Sphinx account (`sign_in`, ./native-pay `signInAsk`). Any page
// may ask for a tap or a buzz (`strut/haptics/play`, @strut/kit/haptics):
// this page plays it on the device, which the frame cannot. An app that
// declares `geolocation` may ask where the person is (`strut/location/read`,
// @strut/kit/location): this page asks the browser, since WebKit gives a
// sandboxed frame no location at all. An app that declares outside hosts for
// its pictures (`csp.resourceDomains`) may ask this page to load one
// (`strut/image/load`, @strut/kit/image, ./host-images): the frame's own
// request carries no Referer, which a map's tile server asks for.
import { getHostLocale, setHostLocale, subscribeHostLocale } from "./words";
import { LOCALE_CAPABILITY, LOCALE_PASS_THROUGH, LOCALE_SET_METHOD, parseSetLocaleParams, workerSteps, type WorkerSteps } from "@strut/kit/folds";
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { McpUiHostContext, McpUiTheme } from "@modelcontextprotocol/ext-apps/app-bridge";
import { Client, ProtocolError, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  WALLET_CAPABILITY, nativeWalletNotifications, nativeWalletOf, probeNativeWallet, relayNativeWallet,
  type NativeWalletApp, type RelayBridge,
} from "@strut/kit/wallet";
import { parsePlacement, creditOf, type CreditView, type PlacementController } from "./account-widget";
import { checkChallenge } from "./challenge";
import { createHostWalletProbe, sellerOf as sellerBase, signInAsk, walletAsk, type SignInAsk, type WalletAsk } from "./native-pay";
import { remoteAppLink, remoteHere } from "./remote-app";
import { storePurse } from "./store-purse";
import { CHANNELS_CAPABILITY, relayChannels } from "@strut/kit/channels";
import { PAGE_CONTEXT, UI_CONTEXT } from "../../kit/src/links";
import { HOST_WALLET_CONTEXT } from "../../kit/src/host";
import { CAMERA_CAPABILITY, CAMERA_CAPTURE_METHOD, CAMERA_PASS_THROUGH, parseCaptureParams, type CameraActionResult, type CameraCapture, type CameraPhoto, type CameraScanResult, type CameraUndoLastResult } from "@strut/kit/camera";
import { HAPTICS_CAPABILITY, HAPTICS_PASS_THROUGH, HAPTICS_PLAY_METHOD, createHapticsPlayer, hapticsDeviceOf, parsePlayParams, type HapticsPlayer } from "@strut/kit/haptics";
import { LOCATION_CAPABILITY, LOCATION_PASS_THROUGH, LOCATION_READ_METHOD, geolocationOf, readPosition } from "@strut/kit/location";
import { IMAGE_CAPABILITY, IMAGE_LOAD_METHOD, IMAGE_PASS_THROUGH, parseLoadParams } from "@strut/kit/image";
import { LIVE_VIDEO_CAPABILITY, LIVE_VIDEO_MOUNT_METHOD, LIVE_VIDEO_PASS_THROUGH, LIVE_VIDEO_RECT_METHOD, LIVE_VIDEO_STATUS_METHOD, LIVE_VIDEO_UNMOUNT_METHOD, parseLiveVideoMount, parseLiveVideoRectParams, parseLiveVideoUnmount, type LiveVideoSpotStatus } from "@strut/kit/live-video";
import {
  UPLOAD_QUEUE_CAPABILITY,
  UPLOAD_QUEUE_CHANGED_METHOD,
  UPLOAD_QUEUE_CLEAR_METHOD,
  UPLOAD_QUEUE_ENQUEUE_METHOD,
  UPLOAD_QUEUE_LIST_METHOD,
  UPLOAD_QUEUE_PASS_THROUGH,
  UPLOAD_QUEUE_PREVIEW_METHOD,
  UPLOAD_QUEUE_REMOVE_METHOD,
  UPLOAD_QUEUE_RETRY_METHOD,
  parseEnqueueParams,
  parseItemParams,
  parseRetryParams,
  parseScopeParams,
} from "@strut/kit/upload-queue";
import { liveVideoPublishAllowed, mountSpot, moveSpot, unmountSpot, webrtcOf, type LiveVideoSpots } from "./live-video";
import { UploadRefused, createHostUploadQueue, type HostUploadQueue } from "./upload-queue";
import { createImageLoader } from "./host-images";
import { ACCOUNT_CAPABILITY, ACCOUNT_PLACEMENT_METHOD, VISITOR_CAPABILITY, VISITOR_PASS_THROUGH, VISITOR_SIGN_IN_METHOD, VISITOR_SIGN_OUT_METHOD } from "@strut/kit/visitor";
import { API_BASE, apiHeaders, channelSocketUrl, channelTicket, claimPublicCredit, liveCredit, watchedFetch, type BrandStyles } from "./api";
import { signedInWithKey, signOutVisitor, visitorAuth, visitorChannelTicket, visitorInfo, visitorSession, type SignInMethod, type VisitorSession, type WithdrawAnswer } from "./visitor-signin";
import { isWithdrawal, strutLink, tabOpen } from "./app-links";
import { mcpPermissions, strangerMcpPermissions } from "./frame-permissions";
import {
  callPaying, createClaimKeeper, loadPurse, payInTurn, savePurse, visitorHeaders,
  type CallParams, type CallResult, type ClaimEnd, type ClaimKeeper, type PaymentRequired, type PayOutcome, type VisitorPurse,
} from "./visitor-pay";

// The pure parts — where a link leads, what a message becomes — are
// ./app-links (tested there; this module's imports need web/node_modules).
export { appMessage, strutLink } from "./app-links";

export interface AppHostHandlers {
  /** `ui/message`: the text the page sent, for the builder chat. Absent (an
   *  app in a job's timeline: strut's UI has no send box for a job yet,
   *  plans/apps.md §12), the host does not offer the capability. */
  onMessage?: (text: string) => void | Promise<void>;
  /** `ui/open-link` with a strut link: its deep-link params. Absent, or
   *  returning false (not a link this host opens in place), it opens in a
   *  new tab like any other. */
  onNavigate?: (params: Record<string, string>) => boolean | void;
  /** The page's `ui/notifications/initialized`: it has started. */
  onInitialized?: () => void;
  /** A VISITOR's priced launch (plans/paid-runs.md §10), its challenge
   *  checked (./challenge): show the invoice until `settled` says how it
   *  ended — the host keeps claiming it either way — and answer the
   *  credential (`<macaroon>:<preimage>`), `again` for a new invoice, or null
   *  when the visitor cancels. `wallet`, when this page is a native host's
   *  main frame (Peel): ask its wallet first (./native-pay), the QR code
   *  being what is left when it does not pay. Absent, the page's launch
   *  answers that the run was not paid for. */
  onPayment?: (p: PaymentRequired, workflow: string, settled: Promise<ClaimEnd>, wallet?: WalletAsk) => Promise<PayOutcome>;
  /** A VISITOR who signed in with this browser's own key withdraws
   *  (plans/browser-workers.md): their sign-in has no Sphinx address, so the
   *  HOST asks where it goes — the sheet — and sends it. Answer the
   *  withdrawal, or null when they closed the sheet. With it, the host
   *  answers the page's `<package>/withdraw` itself: the page names an amount,
   *  never a destination. Absent, that call goes to the server as it is. */
  onWithdraw?: (ask: WithdrawAsk) => Promise<WithdrawAnswer | null>;
  /** A VISITOR's page asks to sign the visitor in (plans/app-repos.md §5):
   *  sign them in to its server — this one, or `from` — by one of `methods`
   *  (the sheet), answering the session, or null when they closed it.
   *  `sphinx`, when this page is a native host's main frame whose wallet
   *  signs a visitor in (Peel): ask it first (./native-pay `signInAsk`).
   *  `silent` (the page's `{ silent: true }`, @strut/kit/visitor): only
   *  that wallet, and only if it answers without asking the person — no
   *  sheet, no browser key made; null otherwise. Absent, no sign-in is
   *  offered. */
  onSignIn?: (methods: SignInMethod[], sphinx?: SignInAsk, o?: { silent?: boolean }) => Promise<VisitorSession | null>;
  /** The PAGE signed the visitor in or out (`strut/visitor/*`): the account
   *  widget reads who is signed in again. */
  onSession?: () => void;
  /** The page asked for a photo (`strut/camera/capture`, @strut/kit/camera):
   *  the host's camera sheet, the photo the person took or null. Offered only
   *  to a page whose app declares `camera` — the frame itself gets none. */
  onCapture?: (params: CameraCapture) => Promise<CameraPhoto | CameraActionResult | CameraScanResult | CameraUndoLastResult | null>;
  /** The page's live video publishing spots changed (`strut/live-video/*`,
   *  @strut/kit/live-video): the host captures the camera, publishes to
   *  LiveKit, and draws the local preview over the frame
   *  (components/LiveVideoLayer.tsx). Offered only to a page whose app
   *  declares BOTH `camera` and `live-video` plus `csp.resourceDomains`,
   *  on this server, where the browser has WebRTC. */
  onLiveVideo?: (spots: LiveVideoSpots) => void;
}

export interface AppHostOptions {
  frame: HTMLIFrameElement;
  theme: McpUiTheme;
  handlers: AppHostHandlers;
  /** The page's location (default: `window.location`), for `strutLink`. */
  here?: { origin: string; pathname: string };
  /** Where the app lives, as a path prefix: "" here, `/peers/<id>` for a
   *  peer's app, whose tools/call this strut relays to the peer
   *  (plans/apps.md §7.4). */
  base?: string;
  /** A VISITOR's page (the public view, plans/public-surface.md §5): the
   *  relay calls `/public/mcp` with no credential at all. */
  visitor?: boolean;
  /** A visitor's page of ANOTHER strut server (./remote-app): its base URL.
   *  The relay calls `<from>/public/mcp`, its credit is kept under that
   *  server, its links are read against it, and the frame is a stranger's
   *  (no microphone, nothing its version declares). */
  from?: string;
  /** A visitor's app as the server serves it: what a native wallet's sheet
   *  names when it pays for the page's credit. */
  visitorApp?: { name: string; version: string; title: string };
  /** The app as a native host's wallet names it — its identity, the seller
   *  whose app it is, its title and `wallet:` request (specs/WALLET.md §1.1,
   *  ./native-pay `nativeWalletApp`) — for an app that requests a wallet: a
   *  member's page or a visitor's, this server's or another's. When this
   *  page is a native host's main frame (Peel's web view), the host's wallet
   *  is offered to the page and its `strut/wallet/*` calls are relayed
   *  there; anywhere else it is unused. */
  wallet?: NativeWalletApp;
  /** The app, at the version on screen: the host then carries its
   *  channels (plans/app-channels.md §3) — one socket to this strut's
   *  `/channels` for the page, opened with a ticket on its first join. A
   *  peer's app names its peer, and this strut relays the socket there
   *  (§4). For a visitor's page, a ticket only once the visitor signed in
   *  (plans/app-repos.md §5.1): until then a join waits and tries again. */
  channels?: { name: string; version: string; peer?: string };
  /** This strut's brand (`GET /brand`): each theme's style variables, sent
   *  in the host context so the kit's tokens take them (src/brand.ts). */
  brand?: BrandStyles | null;
  /** The version's declared `permissions` (its build.json), which the
   *  frame's attributes grant (./frame-permissions `frameAttributes`): MCP
   *  Apps' own four are reported in `ui/initialize` as
   *  `hostCapabilities.sandbox.permissions`. */
  permissions?: string[];
  /** The hosts the version declares for its pictures (its build.json's
   *  `resourceDomains`, app.yaml's `csp.resourceDomains`): this page loads a
   *  picture from them when the page asks (`experimental["strut/image"]`,
   *  ./host-images). */
  resourceDomains?: string[];
  /** A visitor's account widget (./account-widget): offered to the page as
   *  `experimental["strut/account"]`, its `strut/account/placement` moving or
   *  collapsing it under the controller's limits. */
  account?: PlacementController;
  /** The app's identity (its document's `strut-app-token`, ./account-widget
   *  `appIdentityOf`): what `run` calls `step_run` as. */
  identity?: string;
  /** The app's name (`book-scanner`, `@peer/app`) and, on a member's page, who
   *  they are: whose upload queue this is (./upload-queue). A visitor's page
   *  asks its own session. */
  appName?: string;
  actor?: string;
  /** The package whose worker steps answer the page (its `worker:`,
   *  `<meta name="strut-worker">`): the account widget reads and withdraws
   *  through its `me` and `withdraw`, and the withdraw sheet answers its
   *  `withdraw`. Absent: the page is no worker's page, and neither is drawn. */
  worker?: string;
  /** The address of the page a person opens this app on — strut's own
   *  (`?app=<key>`), or the framing host's (./embed `embedPage`) — handed to
   *  the app as `strut/page` in its host context, so it can give a link to
   *  paste (@strut/kit `useShareLink`). None: no link to give. */
  page?: string;
  /** This strut UI's own base address (origin + pathname, no query), handed
   *  to signed-in local apps as `strut/ui` (`UI_CONTEXT`) so they can build
   *  standalone artifact/app share links (`?artifact=…&solo=1`). */
  ui?: string;
}

/** What the host's withdraw sheet is asked: the amount the page named (when
 *  it did), and the least and the most one withdrawal may ask now, with the
 *  rate to show fiat by (`<package>/me`). */
export interface WithdrawAsk {
  msat?: number;
  minMsat: number;
  maxMsat: number;
  rate?: { perBtc: Record<string, number> };
}

/** How the host answers a page whose visitor closed the withdraw sheet: a
 *  refusal in `<package>/withdraw`'s own form (`code: sentence`), so a page that
 *  knows the code says nothing. */
export const WITHDRAW_CANCELLED = "cancelled: nothing was withdrawn";

/** What the account widget asks of the connection, for a visitor's page. */
export interface AccountApi {
  /** The visitor's credit at this seller, from the purse's L402 credential; null with none. */
  credit(): Promise<CreditView | null>;
  /** The host's own `step_run` as the app's viewer (the grants and the visitor's
   *  rules apply as for the page); throws the refusal. Absent without the app's identity. */
  run?: (type: string, config: Record<string, unknown>) => Promise<unknown>;
  /** The page's worker steps (`me`, `withdraw`): its package's. Absent on a page that names none. */
  steps?: WorkerSteps;
  /** The same sign-in flow the page's `useVisitor().signIn` draws (the sheet,
   *  Peel's wallet first); absent where the server offers no sign-in. */
  signIn?: () => Promise<VisitorSession | null>;
  /** The host's own withdraw sheet, for a visitor who signed in with this
   *  browser's key (`<package>/me`'s `payout.to` is `lightning`): the withdrawal,
   *  or null when they closed it. Absent where the host draws none. */
  withdraw?: (msat?: number) => Promise<WithdrawAnswer | null>;
}

export interface AppHostConnection {
  bridge: AppBridge;
  /** For a visitor's page: what its account widget reads and does. */
  accountApi?: AccountApi;
  /** A theme change → `ui/notifications/host-context-changed`. */
  setTheme(theme: McpUiTheme): void;
  /** What the page is opened with (`?input=`, ./app-links `appToolInput`)
   *  → `ui/notifications/tool-input`, sent once the page has initialized.
   *  Called again (a link to the same app) it is sent in place, `{}` for
   *  none. */
  setToolInput(args: Record<string, string> | undefined): void;
  /** Tell the page a live video publishing spot's status (`strut/live-video/status`). */
  liveVideoStatus(status: LiveVideoSpotStatus): void;
  close(): Promise<void>;
}

/** What this page holds for the visitor's pages it shows (§10): one visit
 *  per browser — the runs launched under it are the ones its pages read
 *  back — the credit credential, credentials paid for and not sent yet, and
 *  every invoice shown and not settled. In this page's `localStorage`, never
 *  a frame's: a run may wait days for a person (plans/visitor-tasks.md §5),
 *  so the visitor who comes back tomorrow, in another tab, still reads the
 *  runs they launched and spends what those did not use. A purse an older
 *  page left in `sessionStorage` moves over once. */
const PURSE_KEY = `strut.visitor:${API_BASE}`;
const purseStorage = (() => {
  try {
    if (typeof localStorage === "undefined") return undefined;
    if (localStorage.getItem(PURSE_KEY) === null && typeof sessionStorage !== "undefined") {
      const old = sessionStorage.getItem(PURSE_KEY);
      if (old !== null) {
        localStorage.setItem(PURSE_KEY, old);
        sessionStorage.removeItem(PURSE_KEY);
      }
    }
    return localStorage;
  } catch {
    return undefined;
  }
})();
const visitorPurse = loadPurse(purseStorage, PURSE_KEY);
const savePurseNow = () => savePurse(purseStorage, PURSE_KEY, visitorPurse);
savePurseNow();
/** Every invoice shown is claimed until it settles or ends, apart from any
 *  sheet: a phone that pays after the visitor pressed Cancel still buys
 *  credit. Those a reload found pending are watched again. */
const claimKeeper = createClaimKeeper({ purse: visitorPurse, claim: claimPublicCredit, save: savePurseNow });
claimKeeper.resume();
/** One payment sheet at a time for that purse, whichever frame asked. */
const visitorPayTurn = payInTurn(visitorPurse);

/** What the page holds for one server's visitor pages: the purse, its
 *  claims, its one-sheet-at-a-time turn. */
interface VisitorWallet {
  purse: VisitorPurse;
  save: () => void;
  keeper: ClaimKeeper;
  payTurn: ReturnType<typeof payInTurn>;
}
const thisServer: VisitorWallet = { purse: visitorPurse, save: savePurseNow, keeper: claimKeeper, payTurn: visitorPayTurn };
/** The native host's wallet for a visitor's credit (Peel's web view),
 *  asked once per page what it takes: warmed as a visitor's relay connects,
 *  so a priced launch never waits on the question (./native-pay). */
export const hostWallet = createHostWalletProbe();

/** The strut server a page's app is of, as a native wallet's sheet names
 *  it and keys its connection by: another server's base (`from`), or this
 *  one's — the page's own origin on a box that serves it (a direct open,
 *  where the native host checks against the origin it loaded). */
export const sellerOf = (from?: string) => sellerBase(from, API_BASE, location.href);

/** Where this page plays haptics, found on the first frame that connects
 *  (Peel's handler, else a phone browser's vibration): one player for every
 *  frame on the page, so two apps on screen share its limits. Null: nothing
 *  here plays one, and no page is offered it. */
let hapticsPlayer: HapticsPlayer | null | undefined;
export function pageHaptics(): HapticsPlayer | null {
  if (hapticsPlayer === undefined) {
    const device = hapticsDeviceOf(window);
    hapticsPlayer = device ? createHapticsPlayer(device, { visible: () => document.visibilityState === "visible" }) : null;
  }
  return hapticsPlayer;
}

/** A link a page may open in a new tab: the web's own, and mail. Never a
 *  `javascript:` URL, which a new window runs on THIS page's origin. */
const OPENABLE = /^(https?|mailto):$/;
/** An app's own link the page may hand to the device: Peel's
 *  (`peel://strut/link?…`, plans/people-and-hosts.md §2.1). Followed in
 *  place, so the device opens Peel and no blank tab is left behind. */
const APP_SCHEME = /^peel:$/;

/** This server's, or ANOTHER server's (`from`): one purse per server, so two
 *  servers never see each other's visit or credit. Another server's is the
 *  one the store's Run form keeps for it in this page (./store-purse). */
function visitorWalletFor(from?: string): VisitorWallet {
  return from ? storePurse(from) : thisServer;
}
/** While a paying launch waits, `notifications/progress` for the page's
 *  request this often: the frame's request times out after 60 s unless
 *  progress resets it (ext-apps' `callServerTool` asks for that). */
const PROGRESS_EVERY_MS = 15_000;
/** Whose upload queue it is while nobody is signed in. */
const NOBODY = "";

/** The MCP client the relay forwards through: one per frame, over `/mcp`
 *  (or a peer's, `/peers/<id>/mcp`), the UI's credential on every request.
 *  A visitor's goes to `/public/mcp` with no credential of the UI's, naming
 *  the visit and, once paid, presenting the credit credential. */
export function createRelayClient(base = "", visitor = false, from?: string): { client: Client; transport: StreamableHTTPClientTransport } {
  const client = new Client({ name: "strut-ui", version: "0" });
  const remote = visitor && !!from;
  const url = remote ? new URL(`${from}/public/mcp`) : new URL(`${API_BASE}${visitor ? "/public" : base}/mcp`, location.href);
  // The visit and the credit are that server's alone: sent there and nowhere else.
  const purse = visitor ? visitorWalletFor(remote ? from : undefined).purse : undefined;
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: visitor ? { credentials: "omit" } : { headers: apiHeaders() },
    // This server's own door: a 401 is the UI's session, ended (./api
    // `watchedFetch`). A peer's 401 is the peer's word, passed on as it is.
    ...(!visitor && !base ? { fetch: watchedFetch } : {}),
    ...(purse
      ? {
          // The visit and its credit; and a signed-in visitor's session —
          // its cookie where the browser sends it, its token beside the
          // credit token (plans/app-repos.md §5.2).
          fetch: (url: string | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            // A signed-in visitor's session: this server's, or the other
            // server's own (`from`) — each sent only to its server.
            const auth = visitorAuth(true, remote ? from : undefined);
            for (const [k, v] of Object.entries({ ...auth, ...visitorHeaders(purse) })) headers.set(k, v);
            return fetch(url, { ...init, headers, credentials: remote ? "omit" : "same-origin" });
          },
        }
      : {}),
  });
  return { client, transport };
}

/** The host context the page is handed at `ui/initialize`, and again on a
 *  theme change: the brand's variables for that theme with it — the
 *  brand's own theme in place of the one asked for when it holds every page
 *  to one (`scheme`, src/brand.ts) — the page's
 *  address when it has one (`strut/page`, @strut/kit `PAGE_CONTEXT`), and
 *  the native host wallet's name when present (`strut/hostWallet`,
 *  @strut/kit `HOST_WALLET_CONTEXT`). */
export function hostContextFor(asked: McpUiTheme, brand?: BrandStyles | null, page?: string, wallet?: string, locale?: string, ui?: string): McpUiHostContext {
  const theme = brand?.scheme ?? asked;
  // The spec types the variables as every standard name; the brand sets a
  // few, and the page reads a missing one as unset.
  const variables = brand?.[theme]?.variables as NonNullable<McpUiHostContext["styles"]>["variables"] | undefined;
  return {
    theme,
    ...(variables ? { styles: { variables } } : {}),
    displayMode: "fullscreen",
    availableDisplayModes: ["fullscreen"],
    // The language picked, else the link's `lang=`, else the browser's (./words): the app and
    // the sheets strut draws over it speak one language.
    locale: locale ?? getHostLocale(),
    timeZone: typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined,
    userAgent: "strut-ui",
    platform: "web",
    ...(page ? { [PAGE_CONTEXT]: page } : {}),
    ...(ui ? { [UI_CONTEXT]: ui } : {}),
    ...(wallet ? { [HOST_WALLET_CONTEXT]: wallet } : {}),
  };
}

/**
 * Connect the relay for a frame: the MCP client to `/mcp` (initialize),
 * then the bridge over the frame's window — BEFORE the document loads, so
 * the page's `ui/initialize` finds a host. The bridge forwards tools/call
 * to the client by itself (`AppBridge.connect`); the two requests strut
 * answers in the page are wired here.
 */
export async function connectAppHost(opts: AppHostOptions): Promise<AppHostConnection> {
  const from = opts.visitor ? opts.from : undefined;
  const { client, transport } = createRelayClient(opts.base, opts.visitor, from);
  await client.connect(transport);
  // A native host's wallet (Peel's Sphinx account), asked what it offers
  // this app before the bridge exists: the offer rides in ui/initialize.
  const native = opts.wallet ? nativeWalletOf(window) : undefined;
  const capability = native && opts.wallet ? await probeNativeWallet(native, opts.wallet) : undefined;
  const walletName = (await hostWallet(window))?.cap.wallet?.trim() || undefined;
  // A visitor's page: who is signed in, and how one signs in to its server
  // (a server from before the sign-in routes answered another origin: none).
  const signIn = opts.visitor && opts.handlers.onSignIn ? await visitorInfo(from).catch(() => null) : null;
  const visitorCap = signIn && (signIn.methods.length || signIn.actor) ? { v: 1 as const, methods: signIn.methods, ...(signIn.actor ? { actor: signIn.actor } : {}) } : undefined;
  // A visitor's page carries channels only where a visitor may sign in, and
  // only this server's: another server's socket is not relayed (yet).
  const channels = opts.visitor ? (visitorCap && !from ? opts.channels : undefined) : opts.channels;
  const accountOn = !!(opts.visitor && opts.account);
  // The camera is the host's (an opaque-origin frame gets none): for an app
  // that declares it, on this server.
  const cameraOn = !!opts.handlers.onCapture && !from && (opts.permissions ?? []).includes("camera");
  // A tap or a buzz, for every page, where this page can play one.
  const haptics = pageHaptics();
  // Where the person is, read by THIS page (WebKit gives a sandboxed frame
  // none): for an app that declares `geolocation`, on this server.
  const geolocation = !from && (opts.permissions ?? []).includes("geolocation") ? geolocationOf(window) : undefined;
  // The hosts the app declares (`csp.resourceDomains`): the only ones THIS
  // page reaches on its behalf (@strut/kit's declared-hosts), and the ones a
  // `live-video` app's page joins rooms on itself (its CSP lets it). On this
  // server, never a stranger's page, whose hosts would then see this site's
  // name.
  const declaredHosts = !from ? (opts.resourceDomains ?? []).filter((h) => typeof h === "string") : [];
  // Pictures from them, loaded by THIS page (the frame's own request
  // carries no Referer).
  const loadImage = declaredHosts.length ? createImageLoader(declaredHosts) : undefined;
  // Live video camera publishing is the host's (an opaque-origin frame gets
  // no `getUserMedia`): for an app declaring both `camera` and `live-video`
  // plus `csp.resourceDomains`, on this server, where the browser has WebRTC.
  const liveVideoPublishOn = liveVideoPublishAllowed({
    hasHandler: !!opts.handlers.onLiveVideo,
    remote: !!from,
    permissions: opts.permissions,
    declaredHosts,
    hasWebRTC: webrtcOf(window),
  });
  const uploadQueueOn = !!(opts.identity && opts.appName);
  let uploadQueue: HostUploadQueue | undefined;
  const bridge = new AppBridge(
    client,
    { name: "strut-ui", version: "0" },
    {
      serverTools: {},
      openLinks: {},
      sandbox: { permissions: from ? strangerMcpPermissions() : mcpPermissions(opts.permissions) },
      ...(opts.handlers.onMessage ? { message: { text: {} } } : {}),
      experimental: {
        [LOCALE_CAPABILITY]: { v: 1 },
        ...(capability ? { [WALLET_CAPABILITY]: capability } : {}),
        ...(channels ? { [CHANNELS_CAPABILITY]: { v: 1 } } : {}),
        ...(visitorCap ? { [VISITOR_CAPABILITY]: visitorCap } : {}),
        ...(accountOn ? { [ACCOUNT_CAPABILITY]: { v: 1 } } : {}),
        ...(cameraOn ? { [CAMERA_CAPABILITY]: { v: 1, actions: true, scan: true, feedback: true, autoShutter: true, frame: true, pileReview: true } } : {}),
        ...(haptics ? { [HAPTICS_CAPABILITY]: { v: 1 } } : {}),
        ...(geolocation ? { [LOCATION_CAPABILITY]: { v: 1 } } : {}),
        ...(loadImage ? { [IMAGE_CAPABILITY]: { v: 1, hosts: declaredHosts } } : {}),
        ...(liveVideoPublishOn ? { [LIVE_VIDEO_CAPABILITY]: { v: 1, publish: true, hosts: declaredHosts } } : {}),
        ...(uploadQueueOn ? { [UPLOAD_QUEUE_CAPABILITY]: { v: 1 } } : {}),
      },
    },
    { hostContext: hostContextFor(opts.theme, opts.brand, opts.page, walletName, undefined, opts.ui) },
  );
  let currentTheme = opts.theme;
  const stopLocale = subscribeHostLocale(() => {
    void bridge.setHostContext(hostContextFor(currentTheme, opts.brand, opts.page, walletName, getHostLocale(), opts.ui));
  });
  bridge.setRequestHandler(LOCALE_SET_METHOD as never, { params: LOCALE_PASS_THROUGH } as never, (async (params: unknown) => {
    const parsed = parseSetLocaleParams(params);
    if (!parsed.ok) throw new Error(parsed.error);
    const locale = setHostLocale(parsed.locale);
    return { locale };
  }) as never);
  let stopWallet = () => {};
  if (native && capability && opts.wallet) {
    const relay = relayNativeWallet({ bridge: bridge as unknown as RelayBridge, native, app: opts.wallet, capability });
    stopWallet = nativeWalletNotifications(window).register(opts.wallet, relay.notify);
  }
  const channelRelay = channels
    ? relayChannels({
        bridge: bridge as unknown as Parameters<typeof relayChannels>[0]["bridge"],
        async open(client) {
          const { ticket } = opts.visitor ? await visitorChannelTicket(channels.name, channels.version) : await channelTicket(channels.name, channels.version, channels.peer);
          return new WebSocket(channelSocketUrl(ticket, client));
        },
      })
    : undefined;
  // Sign the visitor in: the page's `strut/visitor/sign-in` and the account
  // widget's button are the one flow.
  const signInFlow = visitorCap
    ? async (o?: { silent?: boolean }) => {
        // Peel's web view: the person's Sphinx account signs the visitor in.
        const sphinx = signInAsk({ wallet: await hostWallet(window), seller: sellerOf(from), app: opts.visitorApp });
        const session = await opts.handlers.onSignIn!(visitorCap.methods as SignInMethod[], sphinx, o?.silent === true ? { silent: true } : undefined);
        if (session) uploadQueue?.setActor(session.actor);
        return session;
      }
    : undefined;
  if (signInFlow) {
    bridge.setRequestHandler(VISITOR_SIGN_IN_METHOD as never, { params: VISITOR_PASS_THROUGH } as never, (async (params: unknown) => {
      const silent = (params as { silent?: unknown } | undefined)?.silent === true;
      const session = await signInFlow(silent ? { silent } : undefined);
      opts.handlers.onSession?.();
      return session ? { actor: session.actor } : {};
    }) as never);
    bridge.setRequestHandler(VISITOR_SIGN_OUT_METHOD as never, { params: VISITOR_PASS_THROUGH } as never, (async () => {
      await signOutVisitor(from);
      uploadQueue?.setActor(NOBODY);
      opts.handlers.onSession?.();
      return {};
    }) as never);
  }
  if (accountOn) {
    const placement = opts.account!;
    // A request (the bridge allows one handler per method, so no notification
    // form): answered, or refused, with what the widget will show.
    bridge.setRequestHandler(ACCOUNT_PLACEMENT_METHOD as never, { params: VISITOR_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parsePlacement(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return placement.request(parsed.placement);
    }) as never);
  }
  if (cameraOn) {
    const onCapture = opts.handlers.onCapture!;
    bridge.setRequestHandler(CAMERA_CAPTURE_METHOD as never, { params: CAMERA_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseCaptureParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return (await onCapture(parsed.params)) ?? { cancelled: true };
    }) as never);
  }
  if (haptics) {
    bridge.setRequestHandler(HAPTICS_PLAY_METHOD as never, { params: HAPTICS_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parsePlayParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return { played: haptics.play(parsed.kind) };
    }) as never);
  }
  if (geolocation) {
    // The browser asks the person, naming this site; a page not on screen reads none.
    bridge.setRequestHandler(LOCATION_READ_METHOD as never, { params: LOCATION_PASS_THROUGH } as never, (async () =>
      readPosition(geolocation, { visible: () => document.visibilityState === "visible" })) as never);
  }
  if (loadImage) {
    bridge.setRequestHandler(IMAGE_LOAD_METHOD as never, { params: IMAGE_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseLoadParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return loadImage(parsed.url);
    }) as never);
  }
  if (liveVideoPublishOn) {
    const onLiveVideo = opts.handlers.onLiveVideo!;
    let spots: LiveVideoSpots = {};
    const set = (next: LiveVideoSpots) => {
      if (next !== spots) onLiveVideo((spots = next));
      return { ok: true };
    };
    const handle = <T>(method: string, parse: (p: unknown) => { ok: true; params: T } | { ok: false; error: string }, apply: (p: T) => LiveVideoSpots) =>
      bridge.setRequestHandler(method as never, { params: LIVE_VIDEO_PASS_THROUGH } as never, (async (params: unknown) => {
        const parsed = parse(params);
        if (!parsed.ok) throw new Error(parsed.error);
        return set(apply(parsed.params));
      }) as never);
    handle(LIVE_VIDEO_MOUNT_METHOD, (p) => parseLiveVideoMount(p, declaredHosts), (spot) => mountSpot(spots, spot));
    handle(LIVE_VIDEO_RECT_METHOD, parseLiveVideoRectParams, (move) => moveSpot(spots, move));
    handle(LIVE_VIDEO_UNMOUNT_METHOD, parseLiveVideoUnmount, ({ id }) => unmountSpot(spots, id));
  }
  bridge.onmessage = async (params) => {
    const text = (params.content ?? [])
      .map((c) => (c.type === "text" ? c.text : ""))
      .filter(Boolean)
      .join("\n");
    if (text) await opts.handlers.onMessage?.(text);
    return {};
  };
  // A remote page's links are its own server's: `?app=<other>` is an app
  // there, never one of this strut's (./remote-app `remoteHere`).
  const here = from ? remoteHere(from) : opts.here ?? { origin: location.origin, pathname: location.pathname };
  const identity = opts.identity;
  /** The host's own `step_run` as the app's viewer. Throws `UploadRefused`
   *  where the server said no, anything else where it did not answer. */
  const stepRun = async (type: string, config: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> => {
    const r = (await client
      .request({ method: "tools/call", params: { name: "step_run", arguments: { type, config, app: identity } } }, signal ? { signal } : undefined)
      .catch((err: unknown) => {
        throw err instanceof ProtocolError ? new UploadRefused(err.message) : err;
      })) as CallResult;
    const text = (r.content as Array<{ type: string; text?: string }> | undefined)?.find((c) => c.type === "text")?.text;
    if (r.isError) throw new UploadRefused(text || `${type} failed`);
    if (r.structuredContent !== undefined) return r.structuredContent;
    try {
      return text === undefined ? undefined : JSON.parse(text);
    } catch {
      return text;
    }
  };
  let initialized = false;
  if (uploadQueueOn) {
    const uq = (uploadQueue = createHostUploadQueue({
      origin: here.origin,
      app: opts.appName!,
      actor: (opts.visitor ? signIn?.actor ?? visitorSession(from)?.actor : opts.actor) ?? NOBODY,
      stepRun,
      onChanged(event) {
        if (initialized) void bridge.notification({ method: UPLOAD_QUEUE_CHANGED_METHOD, params: event as unknown as Record<string, unknown> }).catch(() => {});
      },
    }));
    bridge.setRequestHandler(UPLOAD_QUEUE_LIST_METHOD as never, { params: UPLOAD_QUEUE_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseScopeParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return { items: await uq.list(parsed.params.scope) };
    }) as never);
    bridge.setRequestHandler(UPLOAD_QUEUE_ENQUEUE_METHOD as never, { params: UPLOAD_QUEUE_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseEnqueueParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      // The withdraw sheet asks the person first; the queue must not go around it.
      if (hostsWithdrawal({ name: "step_run", arguments: { type: parsed.params.commitStep } })) throw new Error("a withdrawal cannot be queued");
      return { item: await uq.enqueue(parsed.params) };
    }) as never);
    bridge.setRequestHandler(UPLOAD_QUEUE_REMOVE_METHOD as never, { params: UPLOAD_QUEUE_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseItemParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return { removed: await uq.remove(parsed.params.scope, parsed.params.id) };
    }) as never);
    bridge.setRequestHandler(UPLOAD_QUEUE_CLEAR_METHOD as never, { params: UPLOAD_QUEUE_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseScopeParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return { removed: await uq.clear(parsed.params.scope) };
    }) as never);
    bridge.setRequestHandler(UPLOAD_QUEUE_RETRY_METHOD as never, { params: UPLOAD_QUEUE_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseRetryParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      await uq.retry(parsed.params.scope, parsed.params.id);
      return { ok: true };
    }) as never);
    bridge.setRequestHandler(UPLOAD_QUEUE_PREVIEW_METHOD as never, { params: UPLOAD_QUEUE_PASS_THROUGH } as never, (async (params: unknown) => {
      const parsed = parseItemParams(params);
      if (!parsed.ok) throw new Error(parsed.error);
      return { dataUrl: await uq.preview(parsed.params.scope, parsed.params.id) };
    }) as never);
  }
  bridge.onopenlink = async ({ url }) => {
    const params = strutLink(url, here);
    const inTab = !!params && tabOpen(params);
    if (params && !inTab && opts.handlers.onNavigate && opts.handlers.onNavigate(params) !== false) return {};
    // Another app on a remote page's server: hosted HERE too, never by that
    // server's own UI (./remote-app `remoteAppLink`).
    const hosted = from && params ? remoteAppLink(params, from, new URL(`${API_BASE}/`, location.href).href) : null;
    let href: URL;
    try {
      href = new URL(hosted ?? url, `${here.origin}${here.pathname}`);
    } catch {
      return {};
    }
    if (inTab && params?.["app"] && !hosted) {
      // Another app ALONE in a new tab, the whole window its own (`solo=1`, ./components/SoloApp).
      // This strut's own page, so opened with this one as its opener — the tab starts with a copy
      // of its sessionStorage, the key and person a host handed over (./api), and opens signed in —
      // then cut loose.
      href.searchParams.delete("open");
      href.searchParams.set("solo", "1");
      const w = window.open(href.href, "_blank");
      if (w) w.opener = null;
      return {};
    }
    if (inTab) href.searchParams.delete("open");
    if (OPENABLE.test(href.protocol)) window.open(href.href, "_blank", "noopener");
    else if (APP_SCHEME.test(href.protocol)) window.location.assign(href.href);
    return {};
  };
  // `tool-input` goes after the page's `initialized`, as the spec orders it.
  let toolInput: Record<string, string> | undefined;
  bridge.oninitialized = () => {
    initialized = true;
    opts.handlers.onInitialized?.();
    if (toolInput) void bridge.sendToolInput({ arguments: toolInput });
  };
  const win = opts.frame.contentWindow;
  if (!win) throw new Error("the frame has no window yet");
  await bridge.connect(new PostMessageTransport(win, win));
  /** The page's worker steps: its package's, when it names one. */
  const steps = opts.worker ? workerSteps(opts.worker) : undefined;
  // A visitor who signed in with this browser's key withdraws through the
  // host's sheet (plans/browser-workers.md): it reads what they may ask now,
  // then asks them where it goes. The page's own call of its package's
  // `withdraw` and the account widget's button are the one flow.
  const onWithdraw = opts.visitor && identity && steps ? opts.handlers.onWithdraw : undefined;
  const hostWithdraw = onWithdraw && steps
    ? async (msat?: number): Promise<WithdrawAnswer | null> => {
        const me = (await stepRun(steps.me, {})) as { payout?: { minMsat?: number; maxMsat?: number }; rate?: { perBtc?: Record<string, number> } } | undefined;
        const maxMsat = typeof me?.payout?.maxMsat === "number" ? me.payout.maxMsat : 0;
        // Nothing to ask for: a refusal in the step's own form.
        if (!(maxMsat > 0)) throw new Error("over_balance: nothing can be withdrawn right now");
        return onWithdraw({
          ...(msat && msat > 0 ? { msat } : {}),
          minMsat: typeof me?.payout?.minMsat === "number" ? me.payout.minMsat : 0,
          maxMsat,
          ...(me?.rate?.perBtc ? { rate: { perBtc: me.rate.perBtc } } : {}),
        });
      }
    : undefined;
  /** Is this call the page's own withdrawal, which the host answers? */
  const hostsWithdrawal = (p: CallParams) => !!hostWithdraw && !!steps && isWithdrawal(p, steps.withdraw) && signedInWithKey(from);
  // A visitor's page: every call passes through as it is, but a priced
  // launch is paid for here and sent again (./visitor-pay `callPaying`).
  // Set once connected — `connect` sets the plain forwarder — and still
  // before the document loads.
  if (opts.visitor) {
    const pay = opts.handlers.onPayment;
    const w = visitorWalletFor(from);
    void hostWallet(window);
    // The server the credit is bought on, as a native wallet's sheet names it.
    const seller = sellerOf(from);
    bridge.oncalltool = async (params, extra) => {
      // The page's request stays alive while the visitor pays: progress for
      // its token resets the frame's timeout.
      const token = (params as { _meta?: { progressToken?: string | number } })._meta?.progressToken;
      let beats = 0;
      const beat = token === undefined
        ? undefined
        : setInterval(() => {
            void bridge.notification({ method: "notifications/progress", params: { progressToken: token, progress: ++beats, message: "waiting for the payment" } }).catch(() => {});
          }, PROGRESS_EVERY_MS);
      try {
        if (hostsWithdrawal(params as CallParams)) {
          const said = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) });
          try {
            const asked = ((params as CallParams).arguments as { config?: { msat?: unknown } } | undefined)?.config?.msat;
            const a = await hostWithdraw!(typeof asked === "number" ? asked : undefined);
            return (a ? { ...said(JSON.stringify(a)), structuredContent: a } : said(WITHDRAW_CANCELLED, true)) as Awaited<ReturnType<NonNullable<typeof bridge.oncalltool>>>;
          } catch (err) {
            return said(err instanceof Error ? err.message : String(err), true) as Awaited<ReturnType<NonNullable<typeof bridge.oncalltool>>>;
          }
        }
        return (await callPaying(params as CallParams, {
          call: async (p) => (await client.request({ method: "tools/call", params: p }, { signal: extra.mcpReq.signal })) as CallResult,
          purse: w.purse,
          save: w.save,
          pay: (p, workflow) =>
            w.payTurn(async (q, wf): Promise<PayOutcome> => {
              // Junk — an invoice the macaroon does not name, a price that
              // differs from the invoice's — is never shown nor paid.
              const check = checkChallenge(q);
              if (!check.ok) return { error: check.error };
              if (!pay) return null;
              // Claimed from now until it settles or ends, sheet or no sheet,
              // wallet or no wallet; a top-up replaces the credential it was
              // minted to carry from.
              // Until the invoice's own end as decoded, never the seller's word.
              const settled = w.keeper.watch({
                macaroon: q.macaroon,
                expires: new Date(check.checked.expiresAt * 1000).toISOString(),
                ...(q.carries && w.purse.credential ? { carriesFrom: w.purse.credential } : {}),
              });
              // Peel's web view: its wallet pays with one tap, before any QR.
              const wallet = walletAsk({ wallet: await hostWallet(window), p: q, checked: check.checked, seller, app: opts.visitorApp, workflow: wf });
              return pay(q, wf, settled, wallet);
            }, p, workflow),
        })) as Awaited<ReturnType<NonNullable<typeof bridge.oncalltool>>>;
      } finally {
        if (beat) clearInterval(beat);
      }
    };
  }
  const accountApi: AccountApi | undefined = opts.visitor
    ? {
        async credit() {
          const credential = visitorWalletFor(from).purse.credential;
          if (!credential) return null;
          const a = await liveCredit(from ?? API_BASE, credential).catch(() => null);
          return a ? creditOf(a.status, a.body) : null;
        },
        ...(identity ? { run: stepRun } : {}),
        ...(steps ? { steps } : {}),
        ...(signInFlow ? { signIn: signInFlow } : {}),
        ...(hostWithdraw ? { withdraw: hostWithdraw } : {}),
      }
    : undefined;
  return {
    bridge,
    ...(accountApi ? { accountApi } : {}),
    setTheme: (theme) => {
      currentTheme = theme;
      return bridge.setHostContext(hostContextFor(currentTheme, opts.brand, opts.page, walletName, getHostLocale()));
    },
    setToolInput(args) {
      toolInput = args;
      if (initialized) void bridge.sendToolInput({ arguments: args ?? {} });
    },
    liveVideoStatus(status) {
      if (liveVideoPublishOn) void bridge.notification({ method: LIVE_VIDEO_STATUS_METHOD, params: status as unknown as Record<string, unknown> }).catch(() => {});
    },
    async close() {
      stopLocale();
      stopWallet();
      uploadQueue?.close();
      channelRelay?.close();
      await bridge.close().catch(() => undefined);
      await client.close().catch(() => undefined);
    },
  };
}
