import { z } from "zod";
import { defineStep, withAccessedNodes, type StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { PeopleReader } from "../../../people.js";

/**
 * `people/person`: the graph's `Person` for an actor (the id this strut
 * knows someone by when they sign in), made the first time, named as this
 * strut names them (`ctx.services.people`), else by the actor. The same
 * Person the run projector links to the runs and jobs they start
 * (graph/projector.ts `personNode`), so a package links its own nodes to a
 * person through it: Infinite Canvas's card `-SAID_BY->` the Person whose
 * transcript line it quotes. `ref_id` null where this graph keeps no actor
 * on a Person (a swarm's `Person` is jarvis's, keyed by its name).
 */
export default defineStep({
  type: "people/person",
  effect: "write",
  description:
    "The graph node of the person with this actor (the id strut knows them by when they sign in): { ref_id }, made the first time and named as strut names them. " +
    "Link your own nodes to it, e.g. a card -SAID_BY-> the Person who said it. ref_id null: this graph keeps no people.",
  input: z.object({
    actor: z.string().trim().min(1).max(512).describe("The person's actor."),
  }),
  output: z.object({ ref_id: z.string().nullable() }),
  async run(cfg, ctx?: StepContext<StrutCapabilities>) {
    const [{ graphCtx }, { personNode }] = await Promise.all([import("../graph/_shared.js"), import("../../../graph/projector.js")]);
    const backend = await graphCtx(ctx);
    const people = (ctx?.services as { people?: PeopleReader } | undefined)?.people;
    const ref_id = await personNode(backend, cfg.actor, people);
    return ref_id ? withAccessedNodes({ ref_id }, [{ ref_id, node_type: "Person" }]) : { ref_id: null };
  },
});
