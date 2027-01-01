import { useEffect, useRef, useState } from "preact/hooks";
import * as api from "../api";
import { useFileScope } from "../use-artifact-url";
import { connectAppHost, hostWallet, sellerOf, type AppHostConnection, type WithdrawAsk } from "../app-host";
import { nativeWalletOf } from "@strut/kit/wallet";
import { appKey, appToolInput, artifactDownload, isPreviewVersion, namesApp, peerAppLink, uiBaseAddress } from "../app-links";
import { APP_UPDATE_MIN_GAP_MS, APP_UPDATE_POLL_MS, buildStamp, detectAppUpdate, updateKey, type AppUpdate } from "../app-update";
import { frameAttributes, strangerFrameAttributes } from "../frame-permissions";
import { nativeWalletApp, signInAsk, signInNote, type SignInAsk, type WalletAsk } from "../native-pay";
import { strangerDocument } from "../remote-app";
import type { ClaimEnd, PaymentRequired, PayOutcome } from "../visitor-pay";
import { AccountWidget } from "./AccountWidget";
import { LinkSafetyCard } from "./LinkSafetyCard";
import { PeelUpgradeSheet } from "./PeelUpgradeSheet";
import { appIdentityOf, createPlacementController, drawsAccount, initialState, serverNameOf, workerPackageOf, type PlacementController } from "../account-widget";
import { dismissLinkSafety, inviteCodeOf, shouldShowLinkSafety } from "../link-safety";
import { PeelUpgradeApiError, peelUpgradeErrorText, readUpgradeToken, stripUpgradeToken, type PeelUpgradeStatus } from "../peel-upgrade";
import type { FiatRate } from "@strut/kit/folds";
import { PaymentSheet } from "./PaymentSheet";
import { CameraSheet } from "./CameraSheet";
import { LiveVideoLayer } from "./LiveVideoLayer";
import type { LiveVideoSpots } from "../live-video";
import { CAMERA_KEEP_OPEN_MS, staysOpen } from "../camera-pile";
import type { CameraActionResult, CameraCapture, CameraPhoto, CameraScanResult, CameraUndoLastResult } from "@strut/kit/camera";
import { SignInSheet } from "./SignInSheet";
import { WithdrawSheet } from "./WithdrawSheet";
import { useHostWords } from "../use-host-words";
import { signInSilently, signInWithKey, signInWithSphinx, usableMethods, visitorInfo, type SignInMethod, type VisitorSession, type WithdrawAnswer } from "../visitor-signin";

// ── An app's page, hosted (plans/apps.md §7.3) ─────────────────────────────
//
// The version's document is a FILE of the version: its files are listed
// (which mints the read token — `useFileScope`, as for a run's artifacts),
// `dist/index.html` is fetched under that token (the server writes the
// app's identity into it as it serves it), and the TEXT is framed as the
// `srcdoc` of a sandboxed frame (`allow-scripts allow-downloads allow-forms
// allow-pointer-lock allow-orientation-lock`, ../frame-permissions) — an
// `about:srcdoc` document with an opaque origin (`location.origin` is
// "null"), never `allow-same-origin`, no `src` that carries a credential.
// It may save a file it was handed, use the microphone, write to the
// clipboard (a Copy button), and what a game needs: fullscreen, pointer
// lock, the gamepad, the wake lock (`allow="microphone; clipboard-write;
// fullscreen; gamepad; screen-wake-lock"`); none of them sends anything off
// the page. Motion sensors, the camera and geolocation only when the
// version DECLARES them (`app.yaml`'s `permissions:`, read off its
// `dist/build.json`): the attributes are set before the srcdoc, since the
// browser reads them when the frame navigates, and put back to every app's
// when the page goes, so one version's grants never reach the next. `allow-forms` is what lets a
// `<form onSubmit>` work: without it the browser refuses the submission
// before it fires the `submit` event, so the handler never runs ("Blocked
// form submission", 2026-11-10 — Jamie's SecretBox, strut/views'
// LaunchForm and every form the builder wrote). A form still goes nowhere:
// the document's CSP says `form-action 'none'`. Not a `blob:`
// URL: a blob document's `location.origin` is its creator's while its
// pathname is the whole blob URL, and a JSON-schema validator bundled into
// the MCP SDK does `new URL(location.origin + location.pathname)` at module
// time — the bundle died before the page could mount (2026-10-21). The
// relay (../app-host) is connected over the frame's window BEFORE the
// document loads, so the page's `ui/initialize` finds a host; its
// tools/call go to `/mcp` as they are. The same component renders an app a
// job delivered (the builder's, by name) in the job timeline and the
// artifact viewer. A PEER's app (plans/apps.md §7.4) is the same with every
// URL under `/peers/<id>`: this strut's read-through reads its listing and
// document, and relays its tools/call to the peer with the token on file.
// A VISITOR's page (the public view) may launch a workflow anyone may run;
// when it costs something this host — never the frame — shows the invoice
// over the frame and pays (./PaymentSheet, plans/paid-runs.md §10), through
// a native host's wallet first when this page runs in one (Peel). It may
// ask to sign the visitor in (`useVisitor`, plans/app-repos.md §5): this
// host draws the sheet over the frame (./SignInSheet) and keeps the
// session; the page learns the actor, never a key. In a native host's web
// view whose wallet signs a visitor in (Peel), the person's Sphinx account
// is asked first: its own sheet is the sign-in (plans/app-payments.md §4.4).
// There, a visitor's page whose version requests a wallet is offered the
// person's, as a member's is (specs/WALLET.md §1.1, plans/app-payments.md
// §11 R8): its identity names the SELLER, the server whose app it is.
// A visitor's page of ANOTHER strut server (`app.from`, ../remote-app,
// specs/API.md §17.9) is read from that server, its calls relayed there,
// the visitor signed in THERE (the session kept here under that server),
// and framed as a STRANGER's: this UI's CSP written ahead of its document,
// no microphone and nothing its version declares (the frame runs on this
// strut's origin, whose grants a feature would hand it) — but its wallet
// request, which is the person's to grant on the native host's sheet.

/** The frame every app starts in (../frame-permissions). Constant, so a
 *  render never writes over what the effect set for the version on screen. */
const BASE_FRAME = frameAttributes();

const hostOf = (base: string) => {
  try {
    return new URL(base).host;
  } catch {
    return base;
  }
};

/** What the host renders: a workspace app at a version — here, or on `peer`
 *  — or, with `from`, another strut server's public app (a visitor's page). */
export type HostedApp = { name: string; version: string; peer?: string; from?: string; title?: string };

export function AppHost(props: {
  app: HostedApp;
  /** Bumped to reload the frame (a new version published, the Reload button). */
  reload?: number;
  theme?: "light" | "dark";
  /** `ui/message` from the page: for the builder chat. None in a job's
   *  timeline (no send box for a job here yet, §12). */
  onMessage?: (text: string) => void | Promise<void>;
  /** `ui/open-link` with a strut deep link: its params (absent: a new tab).
   *  A peer's page names apps on the peer, so its `app=<name>` arrives as
   *  `@<peer>/<name>`, and any other strut link of its opens in a new tab.
   *  False: not one to open in place, so a new tab. */
  onNavigate?: (params: Record<string, string>) => boolean | void;
  /** What a link opened the app with (`?input=`): `tool-input` once the
   *  page has initialized, and again, in place, whenever it changes. */
  toolInput?: Record<string, string>;
  /** A VISITOR's page (plans/public-surface.md §5): the document of the
   *  public view (`/public/apps/<name>/document`, its visitor's identity
   *  written in) and calls to `/public/mcp`, with no credential. */
  visitor?: boolean;
  /** The page is on screen: it initialized, or it loaded and never will
   *  (a page without the apps SDK), or it could not be loaded. Once per
   *  load. A host that frames strut fades in on it (../embed `reportReady`). */
  onReady?: () => void;
  /** The address of the page a person opens this app on (strut's own, or
   *  the framing host's): handed to the app so it can give a link to paste
   *  (../app-host `page`). None: it gives none. */
  page?: string;
  /** The host client asked to suppress the visitor's account overlay widget
   *  (`?account=none`). */
  noAccount?: boolean;
  /** True when the caller explicitly requested a specific version (`@vN`),
   *  so update checks only look for in-place rebuilds, not newer versions. */
  pinnedVersion?: boolean;
}) {
  const words = useHostWords();
  /** When the person clicks Refresh on an update notice that points to a newer
   *  version, this overrides `props.app.version` in place until props change. */
  const [overrideVersion, setOverrideVersion] = useState<string | null>(null);
  useEffect(() => {
    setOverrideVersion(null);
  }, [props.app.name, props.app.version, props.app.peer]);
  const app = overrideVersion ? { ...props.app, version: overrideVersion } : props.app;
  const from = app.from;
  const visitor = !!props.visitor || !!from;
  // The version's token comes from its (cached) listing; a visitor has none.
  const scope = useFileScope(visitor ? null : api.appFilesScope(app.name, app.version, app.peer));
  const ready = visitor || !!scope;
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [state, setState] = useState<{ status: "loading" | "ready" | "error"; error?: string }>({ status: "loading" });
  /** Build stamp of the document currently running in the frame, for detecting
   *  newer versions or in-place rebuilds while this tab stays open. */
  const loadedBuildRef = useRef<{ version: string; stamp: string | null } | null>(null);
  const [updateAvailable, setUpdateAvailable] = useState<AppUpdate | null>(null);
  const dismissedUpdateRef = useRef<string | null>(null);
  /** A priced launch the visitor is asked to pay, and where its answer goes. */
  const [payment, setPayment] = useState<{
    p: PaymentRequired;
    workflow: string;
    settled: Promise<ClaimEnd>;
    wallet?: WalletAsk;
    done: (o: PayOutcome) => void;
  } | null>(null);
  const paymentRef = useRef(payment);
  paymentRef.current = payment;
  /** The visitor's sign-in the page asked for, and where its answer goes. */
  const [signIn, setSignIn] = useState<{ methods: SignInMethod[]; sphinx?: SignInAsk; note?: string; peel?: boolean; done: (s: VisitorSession | null) => void } | null>(null);
  const signInRef = useRef(signIn);
  signInRef.current = signIn;
  /** A withdrawal the host asks the visitor about (./WithdrawSheet), and
   *  where its answer goes. */
  const [withdrawal, setWithdrawal] = useState<(WithdrawAsk & { done: (a: WithdrawAnswer | null) => void }) | null>(null);
  const withdrawalRef = useRef(withdrawal);
  withdrawalRef.current = withdrawal;
  /** The photo the page asked for (@strut/kit/camera), and where it goes.
   *  `ask` counts the page's asks; a photo handed over at once (`review:
   *  false`) leaves the sheet up for the next ask (../camera-pile). */
  const [camera, setCamera] = useState<(CameraCapture & { app: string; ask: number; done: (p: CameraPhoto | CameraActionResult | CameraScanResult | CameraUndoLastResult | null) => void }) | null>(null);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const cameraAsks = useRef(0);
  /** Closes the sheet left up when the page's next ask does not come. */
  const cameraLinger = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The live video camera publishing spots the page reserved (@strut/kit/live-video), drawn over the frame. */
  const [liveVideo, setLiveVideo] = useState<LiveVideoSpots>({});
  const connRef = useRef<AppHostConnection | null>(null);
  /** A visitor's account widget (../account-widget): its placement, and what
   *  it reads and does through the connection. */
  const [account, setAccount] = useState<{ placement: PlacementController; api: NonNullable<AppHostConnection["accountApi"]> } | null>(null);
  /** The page signed the visitor in or out (the widget reads again). */
  const [sessionTick, setSessionTick] = useState(0);
  /** The widget signed the visitor in or out: the frame loads again as the new viewer. */
  const [restart, setRestart] = useState(0);
  /** Visitor identity & native host wallet for the first-visit link-safety card.
   *  `hostWalletName === undefined` while still checking `hostWallet(window)` so
   *  Peel never flashes the web card. */
  const [visitorActor, setVisitorActor] = useState<string | undefined>(undefined);
  const [hostWalletName, setHostWalletName] = useState<string | null | undefined>(undefined);
  const [linkSafetyDismissed, setLinkSafetyDismissed] = useState(false);
  /** Self-serve Move-to-Peel sheet opened from the Account panel. */
  const [peelUpgrade, setPeelUpgrade] = useState<{ status: PeelUpgradeStatus; rate?: FiatRate } | null>(null);
  /** `?upgrade_token=` captured when Peel opens an upgrade invite's app URL.
   *  Cleared and stripped from the URL once `POST /visitors/session` links it. */
  const upgradeTokenRef = useRef<string | undefined>(readUpgradeToken());
  const autoUpgradeAttemptedRef = useRef(false);
  const consumeUpgradeToken = () => {
    upgradeTokenRef.current = undefined;
    stripUpgradeToken();
  };
  const handlers = useRef({ onMessage: props.onMessage, onNavigate: props.onNavigate, onReady: props.onReady });
  handlers.current = { onMessage: props.onMessage, onNavigate: props.onNavigate, onReady: props.onReady };
  const inputKey = props.toolInput ? JSON.stringify(props.toolInput) : "";
  const toolInput = useRef(props.toolInput);
  toolInput.current = props.toolInput;
  /** The input the open connection has (or sends at initialize). */
  const sentInput = useRef("");
  const messages = !!props.onMessage;
  /** The brand's own theme, once read, when it holds every page to one
   *  (src/brand.ts `scheme`): the page is handed it (app-host.ts
   *  `hostContextFor`), and the frame around it matches. */
  const [scheme, setScheme] = useState<"light" | "dark" | undefined>(undefined);
  const theme = scheme ?? props.theme ?? "dark";

  useEffect(() => {
    if (!ready) return;
    const frame = frameRef.current;
    if (!frame) return;
    let cancelled = false;
    let conn: AppHostConnection | null = null;
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    let disposePlacement = () => {};
    const markReady = () => {
      clearTimeout(readyTimer);
      if (!cancelled) handlers.current.onReady?.();
    };
    // A page that never initializes is on screen a moment after it loads.
    const onLoad = () => {
      if (frame.getAttribute("srcdoc")) readyTimer = setTimeout(markReady, 1000);
    };
    frame.addEventListener("load", onLoad);
    setState({ status: "loading" });
    void (async () => {
      try {
        // This strut's brand for this app, read beside the document (once per
        // app on this page); a visitor's page reads its look in public.
        // Another server's app is shown in none: this host's brand is not its.
        const brand = from ? Promise.resolve(null) : api.getBrandStyles(visitor, app.name);
        // The version's build.json beside it — what its frame is granted;
        // a visitor's from the public view's listing of the app. Unread, the
        // frame gets what every app gets.
        const infoRead = from
          ? api.getRemotePublicApp(from, app.name).catch(() => null)
          : visitor
            ? api.getPublicApp(app.name).catch(() => null)
            : api.fetchAppBuildInfo(app.name, app.version, scope!.token, app.peer);
        // A seller from before remote hosting answers no page on another
        // origin: say so, rather than a bare "Failed to fetch" at connect.
        if (from && !(await api.remoteHostable(from))) throw new Error(api.notHostableYet(from));
        const html = from
          ? strangerDocument(await api.fetchRemotePublicAppDocument(from, app.name))
          : visitor ? await api.fetchPublicAppDocument(app.name) : await api.fetchAppDocument(app.name, app.version, scope!.token, app.peer);
        const info = await infoRead;
        if (cancelled) return;
        loadedBuildRef.current = { version: app.version, stamp: buildStamp(info as api.AppBuildInfo | null) };
        setUpdateAvailable(null);
        dismissedUpdateRef.current = null;
        // A stranger's version declares nothing this host grants: its
        // wallet request is the person's to grant, on the native host's
        // sheet, never this host's.
        const permissions = !from && Array.isArray(info?.permissions) ? info.permissions : undefined;
        // The hosts its pictures may come from: this page loads one when asked.
        const declared = from ? undefined : (info as { resourceDomains?: unknown } | null)?.resourceDomains;
        const resourceDomains = Array.isArray(declared) ? declared.filter((h): h is string => typeof h === "string") : undefined;
        // In a native host's web view (Peel), the version's wallet request,
        // for its wallet: read only there, and only an app that asks for one
        // is offered a wallet (specs/WALLET.md §1.1). A visitor's page too,
        // a stranger's included (plans/app-payments.md §11 R8): the identity
        // names the seller, whose app it is, which the native host keys the
        // connection by and its sheet names.
        // The title a native host keeps the connection under, and the one a
        // visitor signs in to: the server's name (the employer) when it has
        // one — the host keys the connection by the server, not the app.
        const title = serverNameOf(html) ?? info?.title ?? app.title ?? app.name;
        const wallet = nativeWalletOf(window)
          ? nativeWalletApp({ app, title, request: info?.wallet, seller: sellerOf(from) })
          : undefined;
        // No widget when the host suppresses it (`?account=none` or native
        // `host_capability` `account: false`), or over an app of this server
        // whose version declares none (`account: { style: none }`). Another
        // server's app declares nothing this host honours, though the host
        // itself may still suppress it.
        const host = visitor ? await hostWallet(window) : undefined;
        if (cancelled) return;
        const hostSuppressed = !!props.noAccount || host?.cap.account === false;
        const placement = visitor && drawsAccount(info?.account, { hostSuppressed, remote: !!from })
          ? createPlacementController(initialState(info?.account))
          : undefined;
        if (placement) disposePlacement = () => placement.dispose();
        const resolvedBrand = await brand;
        if (cancelled) return;
        setScheme(resolvedBrand?.scheme);
        const identity = appIdentityOf(html);
        const actor = visitor ? undefined : await api.pageActor();
        if (cancelled) return;
        conn = await connectAppHost({
          frame,
          // The identity the host's own calls are made with: the upload
          // queue's, and a visitor's account widget and withdraw sheet's.
          ...(identity ? { identity } : {}),
          appName: appKey(app),
          ...(actor ? { actor } : {}),
          // Whose worker steps the widget and the withdraw sheet call: the page's package's, when it names one.
          ...(workerPackageOf(html) ? { worker: workerPackageOf(html)! } : {}),
          ...(placement ? { account: placement } : {}),
          theme: props.theme ?? "dark",
          brand: resolvedBrand,
          ...(visitor ? { visitor: true, visitorApp: { name: app.name, version: app.version, title } } : {}),
          ...(from ? { from } : {}),
          ...(app.peer ? { base: api.peerBase(app.peer) } : {}),
          ...(wallet ? { wallet } : {}),
          ...(permissions ? { permissions } : {}),
          ...(resourceDomains?.length ? { resourceDomains } : {}),
          ...(props.page ? { page: props.page } : {}),
          ...(!visitor && !app.peer ? { ui: uiBaseAddress(location.href) } : {}),
          // Channels as the signed-in viewer: a peer's app's are relayed to
          // the peer; a visitor's once they signed in.
          channels: { name: app.name, version: app.version, ...(app.peer ? { peer: app.peer } : {}) },
          handlers: {
            onInitialized: markReady,
            onSession: () => setSessionTick((t) => t + 1),
            // Host-side live video camera publishing: strut captures the camera,
            // publishes to LiveKit, and draws the local preview over the frame.
            onLiveVideo: setLiveVideo,
            // The page's photo: strut's camera sheet, the frame having none.
            // One tap a photo (`review: false`): the sheet stays up a moment
            // after each photo, the next ask taking it over, so the camera
            // never blinks between pages and the pile of shots stays in sight.
            onCapture: (params) =>
              new Promise<CameraPhoto | CameraActionResult | CameraScanResult | CameraUndoLastResult | null>((resolve) => {
                clearTimeout(cameraLinger.current);
                cameraRef.current?.done(null);
                const ask = ++cameraAsks.current;
                const close = () => setCamera((c) => (c?.ask === ask ? null : c));
                setCamera({
                  ...params,
                  app: info?.title ?? app.title ?? app.name,
                  ask,
                  done: (p) => {
                    resolve(p);
                    if (!staysOpen(params, p)) return close();
                    // Up, the next shots waiting in it for the next ask; Cancel, the page going away or no ask in time closes it.
                    setCamera((c) => (c?.ask === ask ? { ...c, done: close } : c));
                    cameraLinger.current = setTimeout(close, CAMERA_KEEP_OPEN_MS);
                  },
                });
              }),
            ...(visitor
              ? {
                  // The visitor signs in (plans/app-repos.md §5.3): through
                  // the native wallet first (Peel: its sheet IS the sign-in),
                  // one tap when this browser's key is all there is, else
                  // the sheet.
                  onSignIn: async (offered: SignInMethod[], sphinx?: SignInAsk, o?: { silent?: boolean }) => {
                    const methods = usableMethods(offered, { sphinx: !!sphinx });
                    // Asked as the page loads: the native wallet alone, signing
                    // in only what it already lets this page (Peel's grant);
                    // with no tap behind it, it asks nobody, so a refusal is
                    // the page's own button, not a sheet.
                    const upgradeToken = upgradeTokenRef.current;
                    if (o?.silent) {
                      let upgradeErr: PeelUpgradeApiError | undefined;
                      const session = await signInSilently(methods, sphinx, from, upgradeToken, (err) => {
                        if (err instanceof PeelUpgradeApiError) upgradeErr = err;
                      });
                      if (session && upgradeToken) consumeUpgradeToken();
                      if (upgradeErr && upgradeToken) {
                        consumeUpgradeToken();
                        setSignIn({
                          methods: [],
                          note: peelUpgradeErrorText(upgradeErr, words),
                          done: () => setSignIn(null),
                        });
                      }
                      return session;
                    }
                    // Nothing this browser can do (a server that signs in
                    // with the Sphinx app alone, opened outside Peel): the
                    // sheet says so, in place of a button that does nothing.
                    if (!methods.length) {
                      const peel = offered.includes("sphinx");
                      return new Promise<VisitorSession | null>((resolve) => {
                        setSignIn({
                          methods: [],
                          note: peel ? words.signInInPeel : words.noSignInHere,
                          ...(peel ? { peel } : {}),
                          done: (s) => {
                            setSignIn(null);
                            resolve(s);
                          },
                        });
                      });
                    }
                    let note: string | undefined;
                    if (sphinx && methods.includes("sphinx")) {
                      try {
                        const r = await signInWithSphinx(sphinx, from, upgradeToken);
                        if (r.outcome === "signed") {
                          if (upgradeToken) consumeUpgradeToken();
                          return r.session;
                        }
                        // Declined, with nothing else to offer: not signed in.
                        if (r.declined && methods.length === 1) return null;
                        note = signInNote(r, sphinx.name, words);
                      } catch (err) {
                        if (err instanceof PeelUpgradeApiError) {
                          if (err.code === "already_linked" || err.code === "account_has_history") consumeUpgradeToken();
                          note = peelUpgradeErrorText(err, words);
                        } else {
                          note = err instanceof Error ? err.message : String(err);
                        }
                      }
                    } else if (methods.length === 1 && methods[0] === "key") return signInWithKey(from);
                    return new Promise<VisitorSession | null>((resolve) => {
                      setSignIn({
                        // The person's own wallet first: it is who they are.
                        methods: methods.includes("sphinx") ? ["sphinx", ...methods.filter((m) => m !== "sphinx")] : methods,
                        ...(sphinx ? { sphinx } : {}),
                        ...(note ? { note } : {}),
                        done: (s) => {
                          setSignIn(null);
                          resolve(s);
                        },
                      });
                    });
                  },
                  // A visitor with no Sphinx address withdraws: strut's
                  // sheet asks where it goes (plans/browser-workers.md).
                  onWithdraw: (ask: WithdrawAsk) =>
                    new Promise<WithdrawAnswer | null>((resolve) => {
                      withdrawalRef.current?.done(null);
                      setWithdrawal({
                        ...ask,
                        done: (a) => {
                          setWithdrawal(null);
                          resolve(a);
                        },
                      });
                    }),
                  onPayment: (p: PaymentRequired, workflow: string, settled: Promise<ClaimEnd>, wallet?: WalletAsk) =>
                    new Promise<PayOutcome>((resolve) => {
                      setPayment({
                        p,
                        workflow,
                        settled,
                        ...(wallet ? { wallet } : {}),
                        done: (o) => {
                          setPayment(null);
                          resolve(o);
                        },
                      });
                    }),
                }
              : {}),
            ...(messages ? { onMessage: (text: string) => handlers.current.onMessage?.(text) } : {}),
            ...(!visitor || handlers.current.onNavigate ? {
              onNavigate: (params: Record<string, string>) => {
                const to = app.peer ? peerAppLink(params, app.peer) : params;
                if (!to) return false;
                if (!visitor) {
                  const download = artifactDownload(to);
                  if (download) {
                    void api.downloadArtifact(download).catch(() => {});
                    return true;
                  }
                }
                if (!handlers.current.onNavigate) return false;
                const opened = handlers.current.onNavigate(to);
                // A link to this page: its input goes to it now, even one
                // equal to the last — the page may have moved since.
                if (opened !== false && namesApp(to["app"], app)) {
                  const args = appToolInput(to["input"]);
                  sentInput.current = args ? JSON.stringify(args) : "";
                  connRef.current?.setToolInput(args);
                }
                return opened;
              },
            } : {}),
          },
        });
        if (cancelled) { await conn.close(); return; }
        connRef.current = conn;
        if (placement && conn.accountApi) setAccount({ placement, api: conn.accountApi });
        // Before the document loads: what initialize is followed by — the
        // input as it is NOW, should it have changed while connecting.
        conn.setToolInput(toolInput.current);
        sentInput.current = toolInput.current ? JSON.stringify(toolInput.current) : "";
        // Every app's attributes and what the version declared, read by the
        // browser at the navigation the srcdoc starts: set first.
        const attrs = from ? strangerFrameAttributes() : frameAttributes(permissions);
        frame.setAttribute("sandbox", attrs.sandbox);
        frame.setAttribute("allow", attrs.allow);
        frame.srcdoc = html;
        setState({ status: "ready" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // A seller that went away between the check and the connect: name it.
        const error = from && err instanceof TypeError ? `${hostOf(from)} did not answer (${message})` : message;
        if (!cancelled) setState({ status: "error", error });
        markReady();
      }
    })();
    return () => {
      cancelled = true;
      disposePlacement();
      setAccount(null);
      // A sheet still open answers its call: the page is going away.
      paymentRef.current?.done(null);
      signInRef.current?.done(null);
      withdrawalRef.current?.done(null);
      cameraRef.current?.done(null);
      // Publishing rooms and camera tracks are stopped with the page.
      setLiveVideo({});
      clearTimeout(cameraLinger.current);
      clearTimeout(readyTimer);
      frame.removeEventListener("load", onLoad);
      connRef.current = null;
      void conn?.close();
      if (frame) {
        frame.setAttribute("sandbox", BASE_FRAME.sandbox);
        frame.setAttribute("allow", BASE_FRAME.allow);
        frame.removeAttribute("srcdoc");
      }
    };
    // The token is the scope's; a reload re-fetches the document (a new
    // version was published under the same label only on a rebuild).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [app.name, app.version, app.peer, from, props.reload, restart, scope?.token, ready]);

  useEffect(() => {
    connRef.current?.setTheme(theme);
  }, [theme]);

  // A new input for the page already open: sent in place, no reload.
  useEffect(() => {
    if (!connRef.current || sentInput.current === inputKey) return;
    sentInput.current = inputKey;
    connRef.current?.setToolInput(toolInput.current);
  }, [inputKey]);

  // Detect when a newer version of this app deploys or the running version is
  // rebuilt in place (e.g. an imported kit like `strut/views` updated) while
  // this tab stays open. Skips visitor/remote/preview frames and hidden tabs.
  useEffect(() => {
    if (visitor || from || isPreviewVersion(app.version) || state.status !== "ready" || !scope?.token) return;
    let alive = true;
    let lastCheckedAt = 0;
    const token = scope.token;
    const check = async () => {
      if (!alive || (typeof document !== "undefined" && document.hidden)) return;
      const loaded = loadedBuildRef.current;
      if (!loaded || loaded.version !== app.version) return;
      const now = Date.now();
      if (now - lastCheckedAt < APP_UPDATE_MIN_GAP_MS) return;
      lastCheckedAt = now;
      try {
        let liveVersion: string | null = null;
        if (!props.pinnedVersion) {
          const apps = await (app.peer ? api.listPeerApps(app.peer) : api.listApps());
          if (!alive) return;
          const found = apps.find((a) => a.name === app.name);
          liveVersion = found?.activeVersion ?? null;
        }
        let latestStamp: string | null = null;
        if (!liveVersion || liveVersion === app.version) {
          const latestInfo = await api.fetchAppBuildInfo(app.name, app.version, token, app.peer);
          if (!alive) return;
          latestStamp = buildStamp(latestInfo);
        }
        const update = detectAppUpdate({
          loadedVersion: app.version,
          loadedStamp: loaded.stamp,
          liveVersion,
          latestStamp,
          pinnedVersion: !!props.pinnedVersion,
        });
        if (!update) return;
        if (dismissedUpdateRef.current === updateKey(update)) return;
        setUpdateAvailable(update);
      } catch {
        // Ignore transient network errors during background update checks.
      }
    };
    const timer = setInterval(() => void check(), APP_UPDATE_POLL_MS);
    const onVisible = () => {
      if (typeof document !== "undefined" && !document.hidden) void check();
    };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    };
  }, [visitor, from, app.name, app.version, app.peer, state.status, scope?.token, props.pinnedVersion]);

  // First-visit web link-safety card: check native host wallet and signed-in
  // visitor actor (never shown inside Peel or to non-p256 visitors).
  useEffect(() => {
    if (!visitor) {
      setVisitorActor(undefined);
      setHostWalletName(null);
      return;
    }
    let on = true;
    hostWallet(window).then(
      (w) => on && setHostWalletName(w?.cap.wallet?.trim() || null),
      () => on && setHostWalletName(null),
    );
    visitorInfo(from).then(
      (i) => on && setVisitorActor(i.actor),
      () => on && setVisitorActor(undefined),
    );
    return () => {
      on = false;
    };
  }, [visitor, from, sessionTick, restart]);

  useEffect(() => {
    setLinkSafetyDismissed(false);
  }, [visitorActor, app.name]);

  // If a returning Peel user lands with `?upgrade_token=` while already
  // holding a visitor session, the app won't re-run `signIn`, so link here.
  useEffect(() => {
    const token = upgradeTokenRef.current;
    if (!visitor || !token || hostWalletName !== "Peel" || !visitorActor || autoUpgradeAttemptedRef.current) return;
    autoUpgradeAttemptedRef.current = true;
    let alive = true;
    void (async () => {
      try {
        const sphinx = signInAsk({ wallet: await hostWallet(window), seller: sellerOf(from), app: { name: app.name, version: app.version, title: app.name } });
        if (!sphinx || !alive) return;
        const r = await signInWithSphinx(sphinx, from, token);
        if (!alive) return;
        if (r.outcome === "signed") {
          consumeUpgradeToken();
          setRestart((n) => n + 1);
        }
      } catch (err) {
        if (!alive) return;
        if (err instanceof PeelUpgradeApiError) {
          consumeUpgradeToken();
          setSignIn({
            methods: [],
            note: peelUpgradeErrorText(err, words),
            done: () => setSignIn(null),
          });
        }
      }
    })();
    return () => {
      alive = false;
    };
  }, [visitor, hostWalletName, visitorActor, from, app.name]);

  const inviteCode = visitor && !from ? inviteCodeOf(app.name) : undefined;
  const linkSafetyMode =
    visitor && state.status === "ready" && hostWalletName !== undefined && !linkSafetyDismissed
      ? shouldShowLinkSafety({
          visitor,
          actor: visitorActor,
          walletName: hostWalletName ?? undefined,
          inviteCode,
        })
      : null;

  return (
    <div class={`app-host${theme === "light" ? " light" : ""}`}>
      {/* Every app's attributes; the effect sets the version's before the srcdoc. */}
      <iframe ref={frameRef} class="app-frame" sandbox={BASE_FRAME.sandbox} allow={BASE_FRAME.allow} title={app.name} />
      {updateAvailable && (
        <div class="app-update-notice" role="status" data-testid="app-update-notice">
          <span>A newer version is available.</span>
          <button
            type="button"
            class="app-update-refresh"
            onClick={() => {
              const next = updateAvailable.version;
              setUpdateAvailable(null);
              dismissedUpdateRef.current = null;
              if (next !== app.version) setOverrideVersion(next);
              else setRestart((n) => n + 1);
            }}
          >
            Refresh
          </button>
          <button
            type="button"
            class="app-update-dismiss"
            aria-label="Dismiss update notice"
            onClick={() => {
              dismissedUpdateRef.current = updateKey(updateAvailable);
              setUpdateAvailable(null);
            }}
          >
            ×
          </button>
        </div>
      )}
      <LiveVideoLayer spots={liveVideo} onStatus={(s) => connRef.current?.liveVideoStatus(s)} />
      {account && visitor && (
        <AccountWidget
          appName={app.name}
          placement={account.placement}
          api={account.api}
          tick={sessionTick}
          onSession={() => setRestart((n) => n + 1)}
          onMoveToPeel={(status, rate) => setPeelUpgrade({ status, ...(rate ? { rate } : {}) })}
          {...(from ? { from } : {})}
        />
      )}
      {peelUpgrade && (
        <PeelUpgradeSheet
          appName={app.name}
          status={peelUpgrade.status}
          onClose={() => setPeelUpgrade(null)}
          onChanged={() => setSessionTick((n) => n + 1)}
          {...(peelUpgrade.rate ? { rate: peelUpgrade.rate } : {})}
          {...(from ? { from } : {})}
        />
      )}
      {linkSafetyMode && (
        <LinkSafetyCard
          mode={linkSafetyMode}
          onDismiss={() => {
            if (visitorActor) dismissLinkSafety(visitorActor, linkSafetyMode);
            setLinkSafetyDismissed(true);
          }}
        />
      )}
      {payment && (
        <PaymentSheet
          payment={payment.p}
          workflow={payment.workflow}
          settled={payment.settled}
          onDone={payment.done}
          {...(payment.wallet ? { wallet: payment.wallet } : {})}
          {...(from ? { seller: hostOf(from) } : {})}
        />
      )}
      {camera && (
        <CameraSheet
          app={camera.app}
          facing={camera.facing}
          maxSide={camera.maxSide}
          review={camera.review}
          pile={camera.pile}
          haptics={camera.haptics}
          frame={camera.frame}
          ask={camera.ask}
          {...(camera.actions ? { actions: camera.actions } : {})}
          {...(camera.scan ? { scan: camera.scan } : {})}
          {...(camera.autoShutter ? { autoShutter: camera.autoShutter } : {})}
          {...(camera.pileReview ? { pileReview: true } : {})}
          onDone={camera.done}
          {...(camera.title ? { title: camera.title } : {})}
        />
      )}
      {signIn && (
        <SignInSheet
          methods={signIn.methods}
          onDone={signIn.done}
          {...(signIn.sphinx ? { sphinx: signIn.sphinx } : {})}
          {...(signIn.note ? { note: signIn.note } : {})}
          {...(signIn.peel ? { peel: true } : {})}
          {...(upgradeTokenRef.current ? { upgradeToken: upgradeTokenRef.current, onUpgradeLinked: consumeUpgradeToken } : {})}
          {...(from ? { from, seller: hostOf(from) } : {})}
        />
      )}
      {withdrawal && (
        <WithdrawSheet
          minMsat={withdrawal.minMsat}
          maxMsat={withdrawal.maxMsat}
          onDone={withdrawal.done}
          {...(withdrawal.msat ? { msat: withdrawal.msat } : {})}
          {...(withdrawal.rate ? { rate: withdrawal.rate } : {})}
          {...(from ? { from } : {})}
        />
      )}
      {state.status !== "ready" && (
        <div class={`app-host-overlay${state.status === "error" ? " is-error" : ""}`}>
          {state.status === "loading" ? words.loadingApp : words.couldNotLoad(state.error ?? "")}
        </div>
      )}
    </div>
  );
}
