import { networkRetryDelay, retryNetworkOnly } from "./network-error.js";
import { createContext, createElement, useContext, useMemo, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StrutClient } from "./client.js";
import { createStaticHost, type StrutHost } from "./host.js";
import { NO_WALLET, type WalletClient } from "./wallet/client.js";
import { NO_CHANNELS, type ChannelsClient } from "./channels/client.js";
import { NO_ACCOUNT, NO_VISITOR, type AccountClient, type VisitorClient } from "./visitor/client.js";
import { NO_CAMERA, type CameraClient } from "./camera/client.js";
import { NO_HAPTICS, type HapticsClient } from "./haptics/client.js";
import { NO_LOCATION, type LocationClient } from "./location/client.js";
import { NO_IMAGES, type ImageClient } from "./image/client.js";
import { NO_LIVE_VIDEO, type LiveVideoClient } from "./live-video/client.js";
import { NO_UPLOAD_QUEUE, type UploadQueueClient } from "./upload-queue/client.js";

const ClientContext = createContext<StrutClient | null>(null);
const HostContext = createContext<StrutHost | null>(null);
const WalletContext = createContext<WalletClient>(NO_WALLET);
const ChannelsContext = createContext<ChannelsClient>(NO_CHANNELS);
const VisitorContext = createContext<VisitorClient>(NO_VISITOR);
const AccountContext = createContext<AccountClient>(NO_ACCOUNT);
const CameraContext = createContext<CameraClient>(NO_CAMERA);
const HapticsContext = createContext<HapticsClient>(NO_HAPTICS);
const LocationContext = createContext<LocationClient>(NO_LOCATION);
const ImagesContext = createContext<ImageClient>(NO_IMAGES);
const LiveVideoContext = createContext<LiveVideoClient>(NO_LIVE_VIDEO);
const UploadQueueContext = createContext<UploadQueueClient>(NO_UPLOAD_QUEUE);

/** The query defaults every hook runs under: a step result is deterministic
 *  (no retry, but a network failure is retried quietly: see network-error.ts), an iframe gets focus events it should not refetch on, and a
 *  read stays fresh for a few seconds so two components asking for the same
 *  runs make one call. */
export function createKitQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: retryNetworkOnly, retryDelay: networkRetryDelay, refetchOnReconnect: true, refetchOnWindowFocus: false, staleTime: 5_000 },
      mutations: { retry: false },
    },
  });
}

export interface StrutProviderProps {
  /** The one call every hook makes (plans/apps.md §3.2). */
  client: StrutClient;
  /** The host behind the page; a page with no bridge gets a static one. */
  host?: StrutHost;
  /** The host's wallet (specs/WALLET.md); a page with none gets `NO_WALLET`. */
  wallet?: WalletClient;
  /** The host's channels (plans/app-channels.md); a page with none gets `NO_CHANNELS`. */
  channels?: ChannelsClient;
  /** The host's sign-in (plans/app-repos.md §5); a page with none gets `NO_VISITOR`. */
  visitor?: VisitorClient;
  /** The host's account widget; a page with none gets `NO_ACCOUNT`. */
  account?: AccountClient;
  /** The host's camera; a page with none gets `NO_CAMERA`. */
  camera?: CameraClient;
  /** The host's haptics; a page with none gets `NO_HAPTICS`. */
  haptics?: HapticsClient;
  /** The host's location; a page with none gets `NO_LOCATION`. */
  location?: LocationClient;
  /** The host's pictures; a page with none gets `NO_IMAGES`. */
  images?: ImageClient;
  /** The host's live video publisher; a page with none gets `NO_LIVE_VIDEO`. */
  liveVideo?: LiveVideoClient;
  /** The host's persistent upload queue; a page with none gets `NO_UPLOAD_QUEUE`. */
  uploadQueue?: UploadQueueClient;
  queryClient?: QueryClient;
  children?: ReactNode;
}

/** What an app is mounted under (§2.4): the client, the host and a
 *  react-query client. A host's own page wraps kit components in it with its
 *  own client. */
export function StrutProvider({ client, host, wallet, channels, visitor, account, camera, haptics, location, images, liveVideo, uploadQueue, queryClient, children }: StrutProviderProps) {
  const qc = useMemo(() => queryClient ?? createKitQueryClient(), [queryClient]);
  const h = useMemo(() => host ?? createStaticHost(), [host]);
  return createElement(
    ClientContext.Provider,
    { value: client },
    createElement(
      HostContext.Provider,
      { value: h },
      createElement(
        WalletContext.Provider,
        { value: wallet ?? NO_WALLET },
        createElement(
          ChannelsContext.Provider,
          { value: channels ?? NO_CHANNELS },
          createElement(VisitorContext.Provider, { value: visitor ?? NO_VISITOR }, createElement(AccountContext.Provider, { value: account ?? NO_ACCOUNT }, createElement(CameraContext.Provider, { value: camera ?? NO_CAMERA }, createElement(HapticsContext.Provider, { value: haptics ?? NO_HAPTICS }, createElement(LocationContext.Provider, { value: location ?? NO_LOCATION }, createElement(ImagesContext.Provider, { value: images ?? NO_IMAGES }, createElement(LiveVideoContext.Provider, { value: liveVideo ?? NO_LIVE_VIDEO }, createElement(UploadQueueContext.Provider, { value: uploadQueue ?? NO_UPLOAD_QUEUE }, createElement(QueryClientProvider, { client: qc }, children))))))))),
        ),
      ),
    ),
  );
}

/** The wallet client of the nearest `StrutProvider` (`NO_WALLET` when the
 *  host offers none) — what `useWallet` is over. */
export function useStrutWallet(): WalletClient {
  return useContext(WalletContext);
}

/** The channels client of the nearest `StrutProvider` (`NO_CHANNELS` when
 *  the host carries none) — what `useChannel` is over. */
export function useStrutChannels(): ChannelsClient {
  return useContext(ChannelsContext);
}

/** The visitor client of the nearest `StrutProvider` (`NO_VISITOR` when the
 *  host offers no sign-in) — what `useVisitor` is over. */
export function useStrutVisitor(): VisitorClient {
  return useContext(VisitorContext);
}

/** The client of the nearest `StrutProvider` — for a component that calls a
 *  step the hooks do not name. */
export function useStrutClient(): StrutClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useStrutClient: no <StrutProvider> above this component");
  return client;
}

export function useStrutHost(): StrutHost {
  const host = useContext(HostContext);
  if (!host) throw new Error("useStrutHost: no <StrutProvider> above this component");
  return host;
}

/** The account widget client of the nearest `StrutProvider` — what `useAccountWidget` is over. */
export function useStrutAccount(): AccountClient {
  return useContext(AccountContext);
}

/** The camera client of the nearest `StrutProvider` — what `useCamera` is over. */
export function useStrutCamera(): CameraClient {
  return useContext(CameraContext);
}

/** The haptics client of the nearest `StrutProvider` — what `useHaptics` is over. */
export function useStrutHaptics(): HapticsClient {
  return useContext(HapticsContext);
}

/** The location client of the nearest `StrutProvider` — what `useLocation` is over. */
export function useStrutLocation(): LocationClient {
  return useContext(LocationContext);
}

/** The pictures client of the nearest `StrutProvider` — what `useImages` is over. */
export function useStrutImages(): ImageClient {
  return useContext(ImagesContext);
}

/** The live video publisher client of the nearest `StrutProvider` — what `<LiveVideo publish />` is over. */
export function useStrutLiveVideo(): LiveVideoClient {
  return useContext(LiveVideoContext);
}

/** The persistent upload queue client of the nearest `StrutProvider` — what `useUploadQueue` is over. */
export function useStrutUploadQueue(): UploadQueueClient {
  return useContext(UploadQueueContext);
}

