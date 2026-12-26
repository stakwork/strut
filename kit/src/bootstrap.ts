/** The kit's BOOTSTRAP (plans/apps.md §2.4) — what the app build puts before
 *  the app bundle in the served document. It connects the MCP Apps client
 *  (`@modelcontextprotocol/ext-apps`: never a hand-rolled postMessage), which
 *  sends `ui/initialize`; applies the host context to the document; reads the
 *  app's file token off the `<meta>` the file route wrote (§7.2); mounts
 *  `<StrutProvider><ErrorBoundary><WorkerGate><App/></WorkerGate></ErrorBoundary></StrutProvider>`
 *  (the gate: a worker page whose viewer may take none of its work shows a
 *  standard screen instead, worker-gate.ts);
 *  reports its size (`ui/notifications/size-changed`, the SDK's observer);
 *  and turns a render failure or a `window.onerror` into `app/report-error`.
 *  Before any of that — before the app's own modules run — a page with no
 *  browser storage gets an in-memory one (`installMemoryStorage`). */
import { App, type AppOptions } from "@modelcontextprotocol/ext-apps";
import { createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { QueryClient } from "@tanstack/react-query";
import { applyHostContext } from "./apply-host-context.js";
import { createBridgeClient, type StrutClient } from "./client.js";
import { ErrorBoundary, createErrorReporter, installWindowErrorReporting, type ErrorReporter } from "./error-boundary.js";
import { BridgeHost } from "./host.js";
import { StrutProvider } from "./provider.js";
import { WorkerGate } from "./worker-gate.js";
import { createBridgeWallet, type WalletBridgeApp, type WalletClient } from "./wallet/client.js";
import { createBridgeChannels, type ChannelsBridgeApp, type ChannelsClient } from "./channels/client.js";
import { createBridgeAccount, createBridgeVisitor, type AccountClient, type VisitorBridgeApp, type VisitorClient } from "./visitor/client.js";
import { createBridgeCamera, type CameraBridgeApp, type CameraClient } from "./camera/client.js";
import { createBridgeHaptics, type HapticsBridgeApp, type HapticsClient } from "./haptics/client.js";
import { createBridgeLocation, type LocationBridgeApp, type LocationClient } from "./location/client.js";
import { createBridgeImages, type ImageBridgeApp, type ImageClient } from "./image/client.js";
import { createBridgeLiveVideo, type LiveVideoBridgeApp, type LiveVideoClient } from "./live-video/client.js";
import { createBridgeUploadQueue, type UploadQueueBridgeApp, type UploadQueueClient } from "./upload-queue/client.js";
import { installWebLN } from "./wallet/webln.js";

// The app's `public/` by path: the build's table module calls this before the
// app's own modules run (plans/app-files-by-path.md).
export { installAppFiles } from "./files.js";

/** A framed page has no browser storage: every host frames it under
 *  `sandbox="allow-scripts"`, never `allow-same-origin`, so its origin is
 *  opaque and `localStorage` / `sessionStorage` throw on first touch — a
 *  library that persists by default (zustand's `persist`, a theme hook)
 *  then warns or breaks the page. Each one that throws (or is missing) is
 *  replaced by an in-memory Storage, so a write lasts the page's life and
 *  nothing more; what should outlive it is `useAppState`'s. Returns the
 *  names it replaced. */
export function installMemoryStorage(win: Window = window): string[] {
  const replaced: string[] = [];
  for (const name of ["localStorage", "sessionStorage"] as const) {
    try {
      if (win[name]) continue;
    } catch {
      // An opaque origin: the getter throws a SecurityError.
    }
    try {
      Object.defineProperty(win, name, { value: memoryStorage(), configurable: true, enumerable: true });
      replaced.push(name);
    } catch {
      // Left as it is.
    }
  }
  return replaced;
}

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  const storage = {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (key: string) => m.get(String(key)) ?? null,
    key: (i: number) => [...m.keys()][i] ?? null,
    removeItem: (key: string) => void m.delete(String(key)),
    setItem: (key: string, value: string) => void m.set(String(key), String(value)),
  };
  return storage as Storage;
}

// At module evaluation: the bundle imports the bootstrap before the app, so
// this runs before any of the app's modules touch storage.
if (typeof window !== "undefined") installMemoryStorage();

/** The bridge transport the SDK's `App` connects over (`PostMessageTransport` by default). */
export type Transport = NonNullable<Parameters<App["connect"]>[0]>;

/** The `<meta name>` the served document carries the app's file token in. */
export const TOKEN_META = "strut-app-token";

/** The file token off the document's `<meta name="strut-app-token">`. */
export function readToken(doc: Document = document): string | undefined {
  const content = doc.querySelector(`meta[name="${TOKEN_META}"]`)?.getAttribute("content");
  return content || undefined;
}

export interface BootstrapOptions {
  /** What `ui/initialize` names the app as. */
  appInfo?: { name: string; version: string };
  /** The document to mount into (the page's by default). */
  document?: Document;
  /** Where to mount: `#root` (created when missing). */
  root?: HTMLElement;
  /** The bridge transport: `PostMessageTransport(window.parent)` by default. */
  transport?: Transport;
  /** How long to wait for the host's `ui/initialize` answer. */
  connectTimeoutMs?: number;
  /** The file token; read from the `<meta>` when omitted. */
  token?: string;
  queryClient?: QueryClient;
  /** Report errors here as well as through `app/report-error`. */
  onError?: ErrorReporter;
  /** Passed to the SDK's `App` (size reports are the bootstrap's to start and stop). */
  appOptions?: Omit<AppOptions, "autoResize">;
}

export interface Mounted {
  app: App;
  client: StrutClient;
  host: BridgeHost;
  /** The host's wallet (specs/WALLET.md): offers nothing unless the host's
   *  `ui/initialize` answer carries `experimental["strut/wallet"]`. */
  wallet: WalletClient;
  /** The host's channels (plans/app-channels.md): none unless its
   *  `ui/initialize` answer carries `experimental["strut/channels"]`. */
  channels: ChannelsClient;
  /** The host's sign-in (plans/app-repos.md §5): none unless its
   *  `ui/initialize` answer carries `experimental["strut/visitor"]`. */
  visitor: VisitorClient;
  /** The host's account widget (`experimental["strut/account"]`). */
  account: AccountClient;
  /** The host's camera (`experimental["strut/camera"]`). */
  camera: CameraClient;
  /** The host's haptics (`experimental["strut/haptics"]`). */
  haptics: HapticsClient;
  /** The host's location (`experimental["strut/location"]`). */
  location: LocationClient;
  /** The host's pictures (`experimental["strut/image"]`). */
  images: ImageClient;
  /** The host's live video publisher (`experimental["strut/live-video"]`). */
  liveVideo: LiveVideoClient;
  /** The host's persistent upload queue (`experimental["strut/upload-queue"]`). */
  uploadQueue: UploadQueueClient;
  reactRoot: Root;
  /** Whether the host answered `ui/initialize`; a page opened with no host
   *  mounts anyway, and its calls fail. */
  connected: boolean;
  /** Unmount the app and close the bridge. */
  unmount(): Promise<void>;
}

/** Connect, apply, mount, report. Resolves once the app is rendered. */
export async function bootstrap(AppComponent: ComponentType, options: BootstrapOptions = {}): Promise<Mounted> {
  const doc = options.document ?? document;
  const token = options.token ?? readToken(doc);
  const app = new App(options.appInfo ?? { name: "strut-app", version: "0" }, {}, { ...options.appOptions, autoResize: false });
  const host = new BridgeHost(app);
  const client = createBridgeClient(app, token);
  // Before connect, so no notification of the host's is missed.
  const wallet = createBridgeWallet(app as unknown as WalletBridgeApp);
  const channels = createBridgeChannels(app as unknown as ChannelsBridgeApp);
  const visitor = createBridgeVisitor(app as unknown as VisitorBridgeApp);
  const account = createBridgeAccount(app as unknown as VisitorBridgeApp);
  const camera = createBridgeCamera(app as unknown as CameraBridgeApp);
  const haptics = createBridgeHaptics(app as unknown as HapticsBridgeApp);
  const location = createBridgeLocation(app as unknown as LocationBridgeApp);
  const images = createBridgeImages(app as unknown as ImageBridgeApp);
  const liveVideo = createBridgeLiveVideo(app as unknown as LiveVideoBridgeApp);
  const uploadQueue = createBridgeUploadQueue(app as unknown as UploadQueueBridgeApp);
  const report = createErrorReporter(client);
  const reporter: ErrorReporter = (error, componentStack) => {
    report(error, componentStack);
    options.onError?.(error, componentStack);
  };
  const uninstall = installWindowErrorReporting(reporter, doc.defaultView ?? window);
  host.subscribe(() => applyHostContext(host.getState().context, doc));

  let connected = false;
  let stopSizeReports = () => {};
  try {
    await app.connect(options.transport, { timeout: options.connectTimeoutMs ?? 15_000 });
    host.connected();
    connected = true;
    // The SDK's observer: `ui/notifications/size-changed` now and on every resize.
    stopSizeReports = app.setupSizeChangedNotifications();
    // `window.webln` for a host that offers a wallet (Peel's Sphinx account).
    if (wallet.capability()) installWebLN(doc.defaultView ?? window, wallet);
  } catch (error) {
    console.warn("[strut] no MCP Apps host answered ui/initialize; mounting without one", error);
  }

  const container = options.root ?? doc.getElementById("root") ?? doc.body.appendChild(Object.assign(doc.createElement("div"), { id: "root" }));
  const reactRoot = createRoot(container);
  reactRoot.render(
    createElement(
      StrutProvider,
      { client, host, wallet, channels, visitor, account, camera, haptics, location, images, liveVideo, uploadQueue, queryClient: options.queryClient },
      createElement(ErrorBoundary, { onError: reporter }, createElement(WorkerGate, null, createElement(AppComponent))),
    ),
  );

  return {
    app, client, host, wallet, channels, visitor, account, camera, haptics, location, images, liveVideo, uploadQueue, reactRoot, connected,
    async unmount() {
      stopSizeReports();
      uninstall();
      reactRoot.unmount();
      await app.close().catch(() => undefined);
    },
  };
}
