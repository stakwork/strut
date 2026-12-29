// Jamie for another app's page (docs/apps.md, `strut/jamie`):
//
//   import { JamieEmbed } from "strut/jamie";
//   <JamieEmbed layout="right-drawer" place="Checkout service" />
//
// A `JamieProvider` around the app lets its own buttons reach the same Jamie
// (`useJamie().ask("Look into this alert")`). What its app.yaml grants:
//
//   grants:
//     workflows: [orchestrator, job, builder, prd-choice-points]
//     steps: [conversation/get, conversation/list, llm/models, acp/agents, acp/models,
//       graph/find, graph/graph-get-batched, graph/graph-neighbors, job/get, job/plan,
//       job/updates, app/claims, journeys/claims, proposal/get, people/names,
//       sheets/get-values, git/pull-request-status, knowledge/test-result]
export { JamieEmbed, type JamiePanelProps } from "./components/JamieEmbed";
export { JamieProvider, useJamie, type JamieAskOptions, type JamieChat, type JamieChatProps } from "./components/JamieProvider";
export type { JamieSlots } from "./components/embed-slots";
export type { JamieLayout, JamiePlace, JamieTrigger } from "./lib/embed";
