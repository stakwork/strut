/**
 * strut/jamie kit entry: embed the single reusable Jamie chat surface in any
 * Strut app using Strut's App-as-Kit pattern (like `strut/views`):
 *
 *   import { JamieEmbed, JamieDock, JamieProvider, useJamieEmbed } from "strut/jamie";
 *
 * The import compiles Jamie's shared Thread, Composer, JobCard, ProposalCard,
 * ArtifactCard, Deliverables, SecretBox, SignInCard, and animations directly
 * into the host app's bundle. When running inside standalone `strut/jamie`,
 * the thread uses first-party `conversation/*`; when embedded in a package
 * app, it uses app-scoped live `conversation/get { scope: "app", wait }`
 * restricted strictly to sessions created by that host app's own orchestrator
 * runs for the viewer.
 *
 * Host app `app.yaml` grants required for live embedded chat:
 *   grants:
 *     workflows: [orchestrator]
 *     steps:
 *       - conversation/get
 *   (Plus optional `llm/models`, `acp/agents`, `acp/models`, `graph/find`,
 *   `job/get`, `job/plan`, `job/updates`, `proposal/get`, `secret/add` for
 *   the corresponding rich cards.)
 */
export { JamieEmbed, type JamieEmbedProps } from "./components/JamieEmbed";
export { JamieDock, type JamieDockProps } from "./components/JamieDock";
export {
  JamieProvider,
  useJamieEmbed,
  type JamieProviderProps,
  type JamieEmbedContextValue,
} from "./components/JamieProvider";
export { Thread, type ThreadProps } from "./components/Thread";
export { defaultJamieTransport, isConversationNotFoundError, type JamieTransport } from "./hooks";
export { newAppSessionId } from "./lib/chat";
