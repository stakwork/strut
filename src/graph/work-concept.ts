/**
 * Per-employee root work-preferences `Concept` bootstrap (1-to-1 per `Person`).
 *
 * Resolves an acting employee's `Person` node via `personNode()`, follows
 * outgoing `HAS_WORK_CONCEPT`, and lazily creates + links one root `Concept`
 * in the backend's default namespace stamped with `owner_actor: actor`.
 *
 * Always resolved via `Person -[:HAS_WORK_CONCEPT]-> Concept`, never by
 * display name alone. Concurrent calls for the same `(backend, actor)` share
 * one in-flight promise (mirroring `personWrites` in `projector.ts`), so
 * simultaneous turns never create duplicate roots.
 */
import type { PeopleReader } from "../people.js";
import type { GraphBackend } from "./backend.js";
import { personNode } from "./projector.js";
import { CONCEPT_TYPE, HAS_WORK_CONCEPT_EDGE, PERSON_TYPE } from "./seed-types.js";

export { HAS_WORK_CONCEPT_EDGE };

export interface WorkConcept {
  /** `ref_id` of the employee's root work `Concept`. */
  ref_id: string;
  /** Display name of the root work `Concept`. */
  name: string;
  /** `ref_id` of the linked `Person` node. */
  person_ref_id: string;
  /** Owning employee actor id (`owner_actor`). */
  owner_actor: string;
}

/** Last 8 characters of `actor`, used to disambiguate root Concept names under
 *  `Concept`'s `concept-name` key spec when two employees share a display name. */
export function shortActorId(actor: string): string {
  const clean = actor.trim();
  return clean.length <= 8 ? clean : clean.slice(-8);
}

/** Canonical root work Concept name for an employee. */
export function workConceptName(displayName: string, actor: string): string {
  const label = displayName.trim() || actor.trim();
  return `${label} · Work Preferences (${shortActorId(actor)})`;
}

/** Starter docs scoping an employee's root Concept strictly to Stadeum work
 *  preferences (Peel personal memory stays out of scope). */
export function workConceptStarterDocs(displayName: string): string {
  const label = displayName.trim() || "this employee";
  return [
    `Work preferences and work-related memory for ${label} in Stadeum.`,
    "",
    "Scope: This tree holds only work preferences, working style, and work-related memory inside Stadeum.",
    "Personal (non-work) memory on Peel is out of scope and must not be stored here.",
  ].join("\n");
}

async function schemasReady(backend: GraphBackend): Promise<boolean> {
  const person = await backend.schemas.schema(PERSON_TYPE);
  if (!person || person.key_spec !== "ref_id" || !person.attributes["actor"]) return false;
  const concept = await backend.schemas.schema(CONCEPT_TYPE);
  if (!concept || !concept.attributes["owner_actor"]) return false;
  return true;
}

async function findByPerson(backend: GraphBackend, personRef: string, actor: string): Promise<WorkConcept | null> {
  const { namespace: ns, dialect: d } = backend;
  const [row] = await backend.query(
    `MATCH ${d.node("p", PERSON_TYPE, { namespace: "$ns", ref_id: "$personRef" })}-[r:${HAS_WORK_CONCEPT_EDGE}]->${d.node("c", CONCEPT_TYPE, { namespace: "$ns" })} ` +
      `WHERE ${d.live("p")} AND ${d.edgeLive("r")} AND ${d.live("c")} ` +
      `RETURN p.ref_id AS person_ref_id, c.ref_id AS ref_id, c.name AS name, c.owner_actor AS owner_actor LIMIT 1`,
    { ns, personRef },
  );
  if (typeof row?.["ref_id"] !== "string") return null;
  return {
    ref_id: row["ref_id"],
    name: typeof row["name"] === "string" ? row["name"] : "",
    person_ref_id: typeof row["person_ref_id"] === "string" ? row["person_ref_id"] : personRef,
    owner_actor: typeof row["owner_actor"] === "string" && row["owner_actor"].trim() ? row["owner_actor"] : actor,
  };
}

/**
 * Read-only lookup of an employee's root work `Concept` via
 * `Person -[:HAS_WORK_CONCEPT]-> Concept`. Never creates a `Person` or `Concept`,
 * and never resolves by display name alone. Returns `null` when absent or when
 * the graph's `Person`/`Concept` schemas do not carry `actor`/`owner_actor`.
 */
export async function findWorkConcept(backend: GraphBackend, actor: string): Promise<WorkConcept | null> {
  const trimmed = actor.trim();
  if (!trimmed) return null;
  if (!(await schemasReady(backend))) return null;
  const { namespace: ns, dialect: d } = backend;
  const [row] = await backend.query(
    `MATCH ${d.node("p", PERSON_TYPE, { namespace: "$ns", actor: "$actor" })}-[r:${HAS_WORK_CONCEPT_EDGE}]->${d.node("c", CONCEPT_TYPE, { namespace: "$ns" })} ` +
      `WHERE ${d.live("p")} AND ${d.edgeLive("r")} AND ${d.live("c")} ` +
      `RETURN p.ref_id AS person_ref_id, c.ref_id AS ref_id, c.name AS name, c.owner_actor AS owner_actor LIMIT 1`,
    { ns, actor: trimmed },
  );
  if (typeof row?.["ref_id"] !== "string" || typeof row?.["person_ref_id"] !== "string") return null;
  return {
    ref_id: row["ref_id"],
    name: typeof row["name"] === "string" ? row["name"] : "",
    person_ref_id: row["person_ref_id"],
    owner_actor: typeof row["owner_actor"] === "string" && row["owner_actor"].trim() ? row["owner_actor"] : trimmed,
  };
}

const workConceptWrites = new WeakMap<GraphBackend, Map<string, Promise<WorkConcept | null>>>();

/**
 * Resolve or lazily create the acting employee's root work `Concept` and link
 * `Person -[:HAS_WORK_CONCEPT]-> Concept` in the backend's default namespace.
 * Serialized per `(backend, actor)` so concurrent turns never create duplicate
 * roots. Returns `null` when `actor` is blank or the graph's schemas do not
 * support `Person.actor` / `Concept.owner_actor`.
 */
export function ensureWorkConcept(backend: GraphBackend, actor: string, people?: PeopleReader): Promise<WorkConcept | null> {
  const trimmed = actor.trim();
  if (!trimmed) return Promise.resolve(null);
  let byActor = workConceptWrites.get(backend);
  if (!byActor) workConceptWrites.set(backend, (byActor = new Map()));
  const running = byActor.get(trimmed);
  if (running) return running;
  const p = bootstrapWorkConcept(backend, trimmed, people).finally(() => byActor.delete(trimmed));
  byActor.set(trimmed, p);
  return p;
}

async function bootstrapWorkConcept(backend: GraphBackend, actor: string, people?: PeopleReader): Promise<WorkConcept | null> {
  if (!(await schemasReady(backend))) return null;
  const personRef = await personNode(backend, actor, people);
  if (!personRef) return null;

  const held = await findByPerson(backend, personRef, actor);
  if (held) return held;

  const person = await backend.reader.getNode(personRef).catch(() => null);
  const graphName =
    (typeof person?.name === "string" && person.name.trim()) ||
    (typeof person?.properties?.["name"] === "string" && (person.properties["name"] as string).trim()) ||
    "";
  const displayName = graphName || (await people?.names([actor]).catch(() => undefined))?.[actor]?.name?.trim() || actor;
  const name = workConceptName(displayName, actor);

  try {
    const created = await backend.nodes.write(
      {
        type: CONCEPT_TYPE,
        data: {
          name,
          description: `Work preferences and work-related memory for ${displayName} in Stadeum.`,
          docs: workConceptStarterDocs(displayName),
          owner_actor: actor,
        },
        created_by: actor,
      },
      "create",
      { namespace: backend.namespace },
    );
    await backend.edges.writeMany([
      { edge: HAS_WORK_CONCEPT_EDGE, source_ref_id: personRef, target_ref_id: created.ref_id, created_by: actor },
    ]);
    return { ref_id: created.ref_id, name, person_ref_id: personRef, owner_actor: actor };
  } catch (e) {
    const again = await findByPerson(backend, personRef, actor);
    if (again) return again;
    throw e;
  }
}
