/**
 * The Claims panel's HTTP door (`plans/claims.md` §2 "UI", §4.2) — onto the
 * same write the chat tools and the `meta/*` twins use.
 *
 * Whoever is at the keyboard is a PERSON: not publisher-scoped, and stamped
 * `person` — so an `ai` author can never edit what they wrote, and their
 * checks are not subject to the producer's sealed check. What a person
 * says about a run is still `asserted` evidence (`by: person`): a person
 * vouched, no instrument measured.
 *
 * Reads are open, like the rest of the read surface; every mutation is
 * behind `requireApiKey` (permissive in dev). Where the claims layer is off
 * (a filesystem workspace, or `STRUT_CLAIMS=0`) the reads answer
 * `{ enabled: false }` — the panel hides itself — and mutations answer 409.
 * Mounted before `/workflows/:name/:version`: it serves
 * `/workflows/:name/evidence`.
 *
 * A JOB's two doors live here too (plans/job-claims.md §5–§6): `GET
 * /jobs/:id/claims`, the job's ledger alone — what a host's job-turn handler
 * reads beside the artifact list — and `POST /jobs/:id/verify`, a person's
 * explicit pass against the job's newest turn.
 */
import type { Context, Hono } from "hono";
import { z } from "zod";
import { carriesApiKey, requireApiKey, unauthorized } from "./auth.js";
import { toSubjectRef, type ClaimActor, type ClaimsAuthoring } from "./claims-authoring.js";
import { CLAIMS_OFF, checkSpecSchema, personSubjectSchema, readSubjectSchema, sealableClaimSpecSchema } from "./claims-schemas.js";
import { nodeOfSubject } from "./graph/claims.js";
import type { Verifier } from "./verify.js";
import type { TrialsCapability } from "./trials.js";
import { withoutSealed } from "./ledger.js";

export interface ClaimsRoutesDeps {
  /** The claims layer, where it is on (see `StrutOptions.claims`). */
  claims: ClaimsAuthoring | null;
  verifier: Verifier | null;
  /** Trials (src/trials.ts), where they are on: `GET /workflows/:name/samples`. */
  trials?: Pick<TrialsCapability, "samples"> | null;
  /** Whether the request holds admin (`full`) scope — required for `?includeSealed=true`.
   *  Defaults to `carriesApiKey` (permissive in dev mode, admin key when `STRUT_API_KEY` is set). */
  isAdmin?: (c: Context) => boolean | Promise<boolean>;
}

/** The HTTP door's actor — a PERSON: unscoped, and stamped as one. Shared
 *  with the publish routes, which apply a YAML `claims:` block the same way.
 *  A door that keeps the Concept tree, so it may write claims about Concepts. */
export const PERSON: ClaimActor = { publisher: "person", scoped: false, concepts: true };

export function claimsRoutes(app: Hono, deps: ClaimsRoutesDeps): void {
  const claims = deps.claims;

  /** Parse the JSON body with a zod shape; a 400 names what is wrong. */
  async function bodyOf<S extends z.ZodType>(c: Context, shape: S): Promise<{ data: z.infer<S> } | { error: string }> {
    const parsed = shape.safeParse(await c.req.json().catch(() => null));
    return parsed.success ? { data: parsed.data } : { error: `invalid body: ${parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")}` };
  }
  /** Authoring results are `{ ok, … } | { error }` — an error is the caller's to fix. */
  const reply = (c: Context, result: unknown) => c.json(result as object, result && typeof result === "object" && "error" in result ? 400 : 200);
  const off = (c: Context) => c.json({ error: CLAIMS_OFF }, 409);
  const id = (c: Context) => c.req.param("id") ?? "";
  const wantsSealed = (c: Context) => {
    const v = c.req.query("includeSealed");
    return v === "true" || v === "1";
  };
  /** Gate `?includeSealed=true`: requires deployment admin API key / full scope. */
  const checkSealedAuth = async (c: Context): Promise<Response | null> => {
    if (!carriesApiKey(c)) return unauthorized(c);
    if (deps.isAdmin && !(await deps.isAdmin(c))) {
      return c.json({ error: "forbidden: includeSealed requires admin (full) scope" }, 403);
    }
    return null;
  };

  // A subject's contract: claims with computed status, latest evidence, their
  // checks, and open slots (questions an external check is waiting on). A
  // Concept's status is main's, or a Concept branch's with `branch`
  // (plans/concept-evals.md item d). Sealed claims are hidden unless
  // `?includeSealed=true` is passed with admin auth.
  app.get("/claims", async (c) => {
    if (!claims) return c.json({ enabled: false, claims: [] });
    const includeSealed = wantsSealed(c);
    if (includeSealed) {
      const denied = await checkSealedAuth(c);
      if (denied) return denied;
    }
    const subject = readSubjectSchema.safeParse({ kind: c.req.query("kind"), name: c.req.query("name") });
    if (!subject.success) return c.json({ error: "kind (step | workflow | job | concept | app | node) and name are required; a node's name is <Type>/<name>, of a package's type" }, 400);
    const branch = c.req.query("branch") || undefined;
    if (branch && subject.data.kind !== "concept") return c.json({ error: "branch reads a Concept's claims: a step's, workflow's, job's, app's or node's status is one across branches" }, 400);
    const rawScope = c.req.query("scope") || undefined;
    if (rawScope && rawScope !== "node" && rawScope !== "tree") return c.json({ error: 'scope must be "node" or "tree"' }, 400);
    if (rawScope && subject.data.kind !== "concept") return c.json({ error: "scope applies to Concept claims only" }, 400);
    const listing = await claims.listClaims(subject.data, {
      ...(branch ? { branch } : {}),
      ...(rawScope ? { scope: rawScope as "node" | "tree" } : {}),
      ...(includeSealed ? { includeSealed: true } : {}),
    });
    // A built-in step has no node in the workspace: it simply has no contract.
    if (!("ok" in listing)) return c.json({ enabled: true, subject: subject.data, claims: [], note: listing.error });
    const verifyCostUsd = deps.verifier ? await deps.verifier.costOf(toSubjectRef(subject.data)).catch(() => 0) : 0;
    return c.json({ enabled: true, subject: listing.subject, ...(listing.branch ? { branch: listing.branch } : {}), claims: listing.claims, ...(verifyCostUsd > 0 ? { verifyCostUsd } : {}) });
  });

  // What the checks said about a workflow's runs, newest run first: each
  // run's evidence on the workflow's claims AND on the claims of the steps
  // it executed. `limit` counts runs, `before` pages past a run id (`next`),
  // `runId` narrows to one run. Sealed evidence excluded unless admin passes `?includeSealed=true`.
  app.get("/workflows/:name/evidence", async (c) => {
    if (!claims) return c.json({ enabled: false, evidence: [] });
    const includeSealed = wantsSealed(c);
    if (includeSealed) {
      const denied = await checkSealedAuth(c);
      if (denied) return denied;
    }
    const limit = Number(c.req.query("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return c.json({ error: "limit must be an integer from 1 to 200" }, 400);
    const runId = c.req.query("runId");
    const before = c.req.query("before");
    const workflow = c.req.param("name");
    const evidence = await claims.listRunEvidence(workflow, { ...(runId ? { runId } : {}), ...(before ? { before } : {}), limit, ...(includeSealed ? { includeSealed: true } : {}) });
    const full = !runId && new Set(evidence.map((e) => e.run.runId)).size === limit;
    return c.json({ enabled: true, workflow, evidence, ...(full ? { next: evidence.at(-1)!.run.runId } : {}) });
  });

  // A workflow's judged runs as rows a training loop reads
  // (specs/EVAL_SPEC.md §9): each run's case, branch, verdicts, time, cost
  // and the runs of its work, and with `transcripts=1` every agent turn they
  // recorded. Admin only, always: it is everything the model saw. `limit`
  // counts runs (1–200), `before` pages past one (`next`), `branch` keeps
  // one branch's (`main`: none), sealed claims' verdicts with
  // `includeSealed=true`.
  app.get("/workflows/:name/samples", async (c) => {
    if (!claims || !deps.trials) return c.json({ enabled: false, samples: [] });
    if (!carriesApiKey(c)) return unauthorized(c);
    if (deps.isAdmin && !(await deps.isAdmin(c))) return c.json({ error: "forbidden: a workflow's samples require admin (full) scope" }, 403);
    const limit = Number(c.req.query("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return c.json({ error: "limit must be an integer from 1 to 200" }, 400);
    const before = c.req.query("before");
    const branch = c.req.query("branch");
    const transcripts = c.req.query("transcripts");
    const workflow = c.req.param("name");
    const out = await deps.trials.samples(workflow, {
      limit,
      ...(before ? { before } : {}),
      ...(branch ? { branch } : {}),
      ...(wantsSealed(c) ? { includeSealed: true } : {}),
      ...(transcripts === "true" || transcripts === "1" ? { transcripts: true } : {}),
    });
    return c.json({ enabled: true, workflow, ...out });
  });

  app.post("/claims", requireApiKey, async (c) => {
    if (!claims) return off(c);
    const body = await bodyOf(c, sealableClaimSpecSchema.extend({ subjects: z.array(personSubjectSchema).min(1) }));
    if ("error" in body) return c.json(body, 400);
    // An eval's sealed claim is an admin's to write, as GET /claims reads it.
    if (body.data.sealed) {
      const denied = await checkSealedAuth(c);
      if (denied) return denied;
    }
    return reply(c, await claims.addClaim(body.data, PERSON));
  });

  app.patch("/claims/:id", requireApiKey, async (c) => {
    if (!claims) return off(c);
    const body = await bodyOf(c, z.object({ text: z.string() }));
    if ("error" in body) return c.json(body, 400);
    return reply(c, await claims.editClaim(id(c), body.data.text, PERSON));
  });

  app.delete("/claims/:id", requireApiKey, async (c) => (claims ? reply(c, await claims.retireClaim(id(c), PERSON)) : off(c)));

  for (const verb of ["attach", "detach"] as const) {
    app.post(`/claims/:id/${verb}`, requireApiKey, async (c) => {
      if (!claims) return off(c);
      const body = await bodyOf(c, z.object({ subject: personSubjectSchema }));
      if ("error" in body) return c.json(body, 400);
      return reply(c, verb === "attach" ? await claims.attachClaim(id(c), body.data.subject, PERSON) : await claims.detachClaim(id(c), body.data.subject, PERSON));
    });
  }

  app.post("/claims/:id/checks", requireApiKey, async (c) => {
    if (!claims) return off(c);
    const body = await bodyOf(c, z.object({ check: checkSpecSchema }));
    if ("error" in body) return c.json(body, 400);
    return reply(c, await claims.addCheck(id(c), body.data.check, PERSON));
  });

  app.patch("/checks/:id", requireApiKey, async (c) => {
    if (!claims) return off(c);
    const body = await bodyOf(c, z.object({ patch: checkSpecSchema }));
    if ("error" in body) return c.json(body, 400);
    return reply(c, await claims.editCheck(id(c), body.data.patch, PERSON));
  });

  app.delete("/checks/:id", requireApiKey, async (c) => (claims ? reply(c, await claims.retireCheck(id(c), PERSON)) : off(c)));

  // A person's own observation on a run — and how an open slot is ANSWERED
  // from the panel (pass `slot`). Always `asserted`, `by: person`. With
  // `job`, about that job's turn `runId` (plans/job-claims.md §7).
  app.post("/claims/:id/evidence", requireApiKey, async (c) => {
    if (!deps.verifier) return off(c);
    const body = await bodyOf(
      c,
      z.object({
        name: z.string().optional(),
        runId: z.string(),
        job: z.string().optional(),
        supports: z.boolean(),
        content: z.string(),
        slot: z.string().optional(),
        subject: personSubjectSchema.optional(),
      }),
    );
    if ("error" in body) return c.json(body, 400);
    const { subject, slot, name, job, ...rest } = body.data;
    return reply(
      c,
      await deps.verifier.addEvidence({
        claim: id(c),
        ...rest,
        ...(name ? { name } : {}),
        ...(job ? { job } : {}),
        ...(slot ? { slot } : {}),
        ...(subject ? { subject: toSubjectRef(subject) } : {}),
        by: "person",
        mode: "asserted",
        includeSealed: true,
      }),
    );
  });

  // A job's ledger alone (plans/job-claims.md §6): every claim about the job
  // with its computed status, the latest evidence (`about` = the turn,
  // `locator` = the screenshot's url), its checks and open slots.
  app.get("/jobs/:id/claims", async (c) => {
    const job = decodeURIComponent(id(c));
    if (!deps.verifier) return c.json({ enabled: false, job, claims: [] });
    const ledger = await deps.verifier.jobLedger(job);
    return ledger ? c.json({ enabled: true, job, claims: ledger }) : c.json({ error: `No job "${job}"` }, 404);
  });

  // Door two (§5): a PERSON verifies the job now, against its newest turn —
  // `manual` checks fire, evidence on an already verified turn appends. The
  // pass and the ledger come back together. `detach: true` answers 202 at
  // once instead (plans/live-artifacts.md §7): the job's host hears each
  // check's evidence and the pass's end through its `jobCallback`, and reads
  // the ledger after. A detached verify while one runs joins it.
  app.post("/jobs/:id/verify", requireApiKey, async (c) => {
    if (!deps.verifier) return off(c);
    const verifier = deps.verifier;
    const job = decodeURIComponent(id(c));
    // No body is "every claim".
    const body = z
      .object({ claims: z.array(z.string()).optional(), detach: z.boolean().optional() })
      .safeParse((await c.req.json().catch(() => null)) ?? {});
    if (!body.success) return c.json({ error: `invalid body: ${body.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ")}` }, 400);
    const opts = body.data.claims ? { claims: body.data.claims } : {};
    if (body.data.detach) {
      if ((await verifier.jobLedger(job)) === null) return c.json({ error: `No job "${job}"` }, 404);
      void verifier.verifyJob(job, opts).catch((err) => console.error(`[verify] job "${job}" failed:`, err));
      return c.json({ job, started: true }, 202);
    }
    const result = await verifier.verifyJob(job, opts);
    if (result.skipped === "unknown-job") return c.json({ error: `No job "${job}"` }, 404);
    return c.json(result);
  });

  // Verify a package-owned node's claims now, against a version and input
  // (`node/verify` is the step's door). Every claim runs; the answer shows
  // the sealed ones only as GET /claims does: `?includeSealed=true` with an
  // admin's (full-scope) key. The verify is kept as a run of its own.
  // `:name{.+}` takes slashed node names (`EnvTask/banking/cert`).
  app.post("/nodes/:type/:name{.+}/verify", requireApiKey, async (c) => {
    if (!deps.verifier) return off(c);
    const includeSealed = wantsSealed(c);
    if (includeSealed) {
      const denied = await checkSealedAuth(c);
      if (denied) return denied;
    }
    const type = decodeURIComponent(c.req.param("type") ?? "");
    const name = decodeURIComponent(c.req.param("name") ?? "");
    const node = `${type}/${name}`;
    if (!nodeOfSubject(node)) {
      return c.json({ error: `a node's name is <Type>/<name>, of a package's type (got "${node}")` }, 400);
    }
    const body = await bodyOf(
      c,
      z.object({
        version: z.string().min(1),
        input: z.record(z.string(), z.any()).default({}),
        claims: z.array(z.string()).optional(),
        explicit: z.boolean().optional(),
      }),
    );
    if ("error" in body) return c.json(body, 400);
    const result = await deps.verifier.verifyNode(node, {
      version: body.data.version,
      input: body.data.input,
      ...(body.data.claims ? { claims: body.data.claims } : {}),
      ...(body.data.explicit !== undefined ? { explicit: body.data.explicit } : {}),
      ...(includeSealed ? { includeSealed: true } : {}),
    });
    if (result.skipped === "unknown-node") return c.json({ error: `No node "${node}" in the graph` }, 404);
    return c.json(includeSealed ? result : withoutSealed(result));
  });
}
