/**
 * strut/jamie kit entry: embed the single reusable Jamie chat surface in any
 * Strut app using Strut's App-as-Kit pattern (like `strut/views`):
 *
 *   import { JamieEmbed, JamieDock, JamieProvider, useJamieEmbed } from "strut/jamie";
 *
 * Core v1 layout modes:
 * - `full`: standalone `strut/jamie` or full-container embed (default)
 * - `left-sidebar` (with `trigger="bottom-bar"`): compact bottom bar with
 *   context chip, input pill, and "Full chat" expand button expanding into a
 *   floating rounded left sidebar (e.g. Infinite Canvas with `theme="paper"`
 *   and `showCanvas`)
 * - `right-drawer`: pop-out right sidebar with history toggle and close button
 *   (e.g. DevOps and Cybersecurity with `theme="dark"`)
 *
 * Host app `app.yaml` grants required for live embedded chat:
 *   grants:
 *     workflows: [orchestrator]
 *     steps:
 *       - conversation/get
 */
export { JamieEmbed, type JamieEmbedProps } from "./components/JamieEmbed";
export { JamieDock, type JamieDockProps } from "./components/JamieDock";
export {
  JamieProvider,
  useJamieEmbed,
  type JamieProviderProps,
  type JamieEmbedContextValue,
  type JamieAskOptions,
  type JamieSeedOptions,
} from "./components/JamieProvider";
export { Thread, type ThreadProps } from "./components/Thread";
export {
  type JamieCodeBlockContext,
  type JamieLinkContext,
  type JamieRenderSlots,
} from "./components/embed-slots";
export { defaultJamieTransport, isConversationNotFoundError, type JamieTransport } from "./hooks";
export { newAppSessionId } from "./lib/chat";
export {
  JAMIE_V1_LAYOUTS,
  JAMIE_THEMES,
  resolveJamieLayout,
  resolveJamieTrigger,
  normalizeJamiePlace,
  buildJamieTurnContext,
  isSettledTurnStatus,
  newlySettledTurns,
  type JamieLayout,
  type JamieTrigger,
  type JamieTheme,
  type JamiePlace,
  type JamieThreadSummary,
  type JamieTurnRequest,
} from "./lib/embed";
