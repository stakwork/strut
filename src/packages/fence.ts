/**
 * The FENCE (plans/marketplace.md §3.5): a step whose version came from a
 * package — its `upstream`, which a fork carries forward — reads only the
 * secrets its package declared (`requires.secrets` and `requires.optional`).
 * The registry hands out the step wrapped (`fenceStep`, at build and for a
 * pinned version), so every way a step runs — a workflow, an agent's tool
 * call, `run_step`, a check, a proposal's apply — passes its
 * `ctx.services.secrets` through the fence, and a name outside the list
 * fails naming the package. Every function of the step is wrapped, not only
 * `run` (`STEP_FUNCTIONS`): the card it writes for a person, its own answer
 * to a gated call and a replay's `onReplay` read behind the same fence.
 *
 * A value set for that package alone (src/package-secrets.ts) is read before
 * the one everybody reads.
 *
 * It also hands the step the secrets its package PROVIDES
 * (`provides.secrets`), and those alone, to manage: `secrets.own`, the run's
 * person's own values apart from the deployment's, wherever the run has a
 * principal; and `secrets.deployment`, the deployment's, only on a call from
 * the package's OWN `admin: true` app shown to an admin (the app door binds
 * that call's `secrets`, `adminSecrets` in src/capabilities.ts). Both come
 * from strut's own capability, out of a step's sight (`secretScopesOf`), so
 * no other step has them. And it takes `secretBlanks` off the step's bag: a
 * package's step writes a secret through its own scopes, or not at all, so
 * a member's call never sets the deployment's. The admin doors come off
 * too: an admin's page call carries them for strut's own `staff/*` and
 * `earnings/*` steps (a package's Workers app calls those), never for a
 * package's code. So does Support's `sphinx`, except for a package whose
 * manifest says `requires.sphinx: true` (shown at install): its steps keep
 * it where the bag holds it — an admin's call from the box's Workers app, a
 * run that app launched (src/apps/tools.ts, createStrut `sendsAsSupport`) —
 * when that app is the package's own (`ctx.app` under its name) and the
 * step is not an agent's tool (`keepsSphinx` below). The view has no
 * `forPrincipal`: the runner binds the bag to the run's person before the
 * step runs, and a package's step works for that person alone — it never
 * reads or manages another person's value by re-binding.
 *
 * And it starts work only as ITS run's person (stadeum plans/software.md §5,
 * item 15: a package never names a person). Each capability that starts a
 * run, or says whom one is for, is handed to it held to the actor and
 * principal the runner gave this step, whatever it passes
 * (`heldToItsRun`), and what only a person or the server does is not on
 * its bag at all.
 *
 * Git tokens the same way (stadeum plans/software.md §5, item 9): a
 * package's step holds `secrets.git(url)`, the run's token for a
 * repository's host, only when its package says `requires.git: true`, which
 * an install shows. Without it the step never sees a token, yet strut's own
 * git steps it calls with its ctx still use the run's: the view answers
 * them (`keepGitTokens`), and they send the token to its host alone.
 *
 * Its node files the same way (src/node-files.ts, plans/package-seams.md
 * §1): `nodeFiles` writes its package's folder on a node, and no other.
 *
 * And PAY (src/payments/package-pay.ts): a package whose `strut.yaml` says
 * `requires.pay: true`, which an install shows, has `ctx.services.pay`,
 * namespaced to it. The fence binds it from the door on the bag the step is
 * called with (`payDoor`, the server's own, over its own ledger), never from
 * the registry: a journey's copy runs the server's registry, and books on
 * the copy. The door itself comes off every package step's bag, and off
 * every other custom step's (`holdStep`), so only strut's own steps hold it;
 * a `pay` a host put on the bag comes off every package step's.
 *
 * And INVITES (src/payments/package-invites.ts) the same way: a package whose
 * `strut.yaml` says `requires.invites: true` has `ctx.services.invites`,
 * bound to the package and to the call (its person, its page), so it makes,
 * lists and cancels only its own invites, on an admin's call from its own
 * page, and learns which of them a person came in by. Bound from the bag's
 * `invitesDoor` the same way, so a copy's invites are the copy's.
 *
 * And WORK A PERSON STARTS (src/human-provider.ts): the package that
 * answers `human` here has `ctx.services.humanStart`, bound to the call's
 * person, to start a run of a workflow whose first step asks them for that
 * work, as the workflow's owner. Strut checks, at each call, that the
 * package still answers `human` and the workflow runs nothing before it asks.
 *
 * And A LINKED BOX'S PAGES copied here (src/apps/peer-pages.ts): that
 * package alone has `ctx.services.peerPages`, to read one peer's pages here
 * and each one's last failed copy, so the customer whose page it is is told,
 * and to put a page of theirs in the public view when their app declares
 * its work.
 *
 * And the graph: its `graph` is the bag's view as ITS package (`ownedBy`,
 * src/graph/scope.ts), so the graph domains its package keeps to itself
 * (`private.domains`) are its to read and write, and every other
 * package's stay hidden from it.
 *
 * Steps only: a bought WORKFLOW is YAML whose `secretsEnv` names a person
 * reads in the install ask; a bought step is code that could ask for any
 * name at run time. Not isolation — the step still has `shell` and `http` —
 * but what the ask said the code may read is then what it can read.
 */
import type { AnyStepDef, StepContext } from "../core.js";
import { gitTokens, keepGitTokens, secretFor, secretScopesOf, type HttpCapability, type NodeClaimsCapability, type SecretScope, type SecretsCapability, type ShellCapability } from "../capabilities.js";
import type { AuthoringCapability } from "../authoring.js";
import { nodeOfSubject } from "../graph/claims.js";
import type { JobsCapability } from "../jobs.js";
import type { PeersCapability } from "../peers.js";
import type { PlacesCapability } from "../people.js";
import type { ProposalsCapability } from "../proposals.js";
import type { RunsCapability } from "../runs.js";
import type { Upstream, WorkspaceStore } from "../workspace.js";
import type { PackageCache } from "./cache.js";
import { readPackage } from "./format.js";
import { nodeFilesAs, type NodeFilesCapability } from "../node-files.js";
import type { PayDoor } from "../payments/package-pay.js";
import type { InvitesDoor } from "../payments/package-invites.js";
import type { HumanStart, HumanStarts } from "../human-provider.js";
import type { PeerPagesCapability, PeerPagesDoor } from "../apps/peer-pages.js";
import type { GraphBackend } from "../graph/backend.js";
import { ownedBy } from "../graph/scope.js";
import { checkedGraph } from "../graph/raw-writes.js";
import { packagePrefixOf } from "../package-lookup.js";

export type Fence = Pick<Upstream, "package" | "secrets" | "git" | "pay" | "invites" | "sphinx" | "peers" | "provides" | "graphTypes">;

/** The fence of every custom step whose ACTIVE version came from a package,
 *  by type — what `buildRegistry` wraps. */
export async function workspaceFences(
  workspace: Pick<WorkspaceStore, "listSteps">,
  graphTypesOf?: (u: Pick<Upstream, "graphTypes" | "digest">) => Promise<string[]>,
): Promise<Record<string, Fence>> {
  const out: Record<string, Fence> = {};
  for (const s of await workspace.listSteps()) {
    if (s.upstream) {
      const { package: pkg, secrets, git, pay, invites, sphinx, peers, provides } = s.upstream;
      const graphTypes = graphTypesOf ? await graphTypesOf(s.upstream) : s.upstream.graphTypes;
      out[s.type] = {
        package: pkg,
        secrets: secrets ?? [],
        ...(git ? { git } : {}),
        ...(pay ? { pay } : {}),
        ...(invites ? { invites } : {}),
        ...(sphinx ? { sphinx } : {}),
        ...(peers ? { peers } : {}),
        ...(provides ? { provides } : {}),
        ...(graphTypes?.length ? { graphTypes } : {}),
      };
    }
  }
  return out;
}

/** Assert that `node` (`<Type>/<name>`) belongs to a graph type declared in
 *  `fence.graphTypes` (a package's `graph/*.yaml`). Throws `node_claims_fenced:`
 *  when the node name is invalid or its type was not declared by the package. */
export function assertNodeTypeInFence(node: string, caller: string, fence: Pick<Fence, "package" | "graphTypes">): void {
  const at = nodeOfSubject(node);
  if (!at) {
    throw new Error(`node_claims_fenced: a node is named <Type>/<name> of a package's type, not "${node}"`);
  }
  const declared = fence.graphTypes ?? [];
  if (!declared.includes(at.type)) {
    const list = declared.length ? `declares only ${declared.join(", ")}` : "declares no graph types";
    throw new Error(`node_claims_fenced: ${caller} came from the package ${fence.package}, which ${list} — it may not author or verify claims on ${at.type}`);
  }
}

/** `nodeClaims` bound to `held`, the context of the step that holds it as
 *  the runner made it: what the step passes is the content alone (node,
 *  text, checks, version, input, claim), never who asks. */
function boundNodeClaims(cap: NodeClaimsCapability, held: StepContext<any>, check?: (node: string) => void): NodeClaimsCapability {
  return Object.freeze<NodeClaimsCapability>({
    addClaim({ node, text, checks, sealed }) {
      check?.(node);
      return cap.addClaim({ node, text, checks, ...(sealed ? { sealed } : {}) }, held);
    },
    verify({ node, version, input, claims, explicit }) {
      check?.(node);
      return cap.verify({ node, version, input, ...(claims ? { claims } : {}), ...(explicit !== undefined ? { explicit } : {}) }, held);
    },
    list({ node }) {
      check?.(node);
      return cap.list({ node }, held);
    },
    attach({ node, claim }) {
      check?.(node);
      return cap.attach({ node, claim }, held);
    },
    remove({ node, claim }) {
      check?.(node);
      return cap.remove({ node, claim }, held);
    },
  });
}

/** `nodeClaims` as a step from `fence.package` holds it: held to the graph
 *  types its package declares, speaking as the package — unless an agent
 *  called it as a tool or an AI-written workflow runs it, when it is the
 *  AI's — and never a sealed caller (no frame, no page), whatever runs it. */
export function fencedNodeClaims(cap: NodeClaimsCapability, type: string, fence: Fence, ctx: StepContext<any>): NodeClaimsCapability {
  const held = { ...ctx, frame: undefined, app: undefined, package: fence.package } as StepContext<any>;
  return boundNodeClaims(cap, held, (node) => assertNodeTypeInFence(node, type, fence));
}

/** The graph types an installed release declares: its upstream's, else — a
 *  release installed before they were recorded — read once off the
 *  release's directory in the package cache, so an older install needs no
 *  reinstall to claim its nodes. */
export function graphTypesResolver(cache: Pick<PackageCache, "dirOf">): (u: Pick<Upstream, "graphTypes" | "digest">) => Promise<string[]> {
  const read = new Map<string, Promise<string[]>>();
  return (u) => {
    if (u.graphTypes) return Promise.resolve(u.graphTypes);
    if (!u.digest) return Promise.resolve([]);
    let p = read.get(u.digest);
    if (!p) {
      p = readPackage(cache.dirOf(u.digest))
        .then((info) => info.items.filter((i) => i.kind === "type").map((i) => i.name).sort())
        .catch(() => []);
      read.set(u.digest, p);
    }
    return p;
  };
}

/**
 * A custom step no package shipped, behind what it may not hold: the
 * trials (an admin's page, or a budgeted job's `knowledge/*` steps, start
 * them) and the node claims as anyone's own (bound to its context, as a
 * model's: stamped `ai`, never sealed). Who runs it never widens that. Its
 * raw graph writes name their types (src/graph/raw-writes.ts). Nor the
 * server's pay and invite doors (`payDoor`, `invitesDoor`): a package's
 * step holds its own `pay` and `invites` through its fence, and no other.
 * Nor a linked box's pages (`peerPagesDoor`): the package that answers
 * `human` reaches them through its fence.
 */
export function holdStep(def: AnyStepDef): AnyStepDef {
  const out: Record<string, unknown> = { ...def };
  for (const name of STEP_FUNCTIONS) {
    const fn = def[name] as ((cfg: unknown, ctx: StepContext<any>, ...rest: unknown[]) => unknown) | undefined;
    if (fn) out[name] = (cfg: unknown, ctx: StepContext<any>, ...rest: unknown[]) => fn.call(def, cfg, heldContext(ctx), ...rest);
  }
  return out as unknown as AnyStepDef;
}

function heldContext(ctx: StepContext<any> | undefined): StepContext<any> {
  const services = ctx?.services as Record<string, unknown> | undefined;
  if (
    !ctx ||
    !services ||
    typeof services !== "object" ||
    (!("trials" in services) && !("nodeClaims" in services) && !services["graph"] && !services["peers"] && !("payDoor" in services) && !("invitesDoor" in services) && !("peerPagesDoor" in services))
  )
    return ctx as StepContext<any>;
  const { trials: _trials, nodeClaims, payDoor: _payDoor, invitesDoor: _invitesDoor, peerPagesDoor: _peerPagesDoor, ...rest } = services;
  const heldCtx = { ...ctx, frame: undefined, app: undefined, agentTool: true } as StepContext<any>;
  const peers = services["peers"] as PeersCapability | undefined;
  const view = {
    ...rest,
    ...(nodeClaims ? { nodeClaims: boundNodeClaims(nodeClaims as NodeClaimsCapability, heldCtx) } : {}),
    ...(services["graph"] ? { graph: checkedGraph(services["graph"] as GraphBackend, ctx) } : {}),
    ...(peers ? { peers: held(peers, { mintAppToken: undefined, set: undefined, delete: undefined }) } : {}),
  };
  UNFENCED.set(view, unfencedServicesOf(services));
  return { ...ctx, services: view };
}

/** `secrets` as a step from `fence.package` may read it — and manage what
 *  the package provides. */
export function fencedSecrets(
  secrets: SecretsCapability,
  type: string,
  fence: Fence,
  via: { shell?: ShellCapability; http?: HttpCapability } = {},
): SecretsCapability {
  const allowed = new Set(fence.secrets);
  const view: SecretsCapability = {
    async get(name: string) {
      if (!allowed.has(name)) {
        const declared = fence.secrets.length ? `declares only ${fence.secrets.join(", ")}` : "declares no secrets";
        throw new Error(`secret_fenced: ${type} came from the package ${fence.package}, which ${declared} — it may not read ${name}`);
      }
      return secretFor(secrets, fence.package, name);
    },
  };
  // The run's token for a repository's host: the step's own only when its
  // package says so; strut's git steps it calls read it either way, and
  // hand it only through the run's own shell and http.
  if (fence.git) view.git = gitTokens(secrets);
  keepGitTokens(view, secrets, via);
  const provided = fence.provides?.secrets ?? [];
  const scopes = provided.length ? secretScopesOf(secrets) : undefined;
  if (scopes?.own) view.own = fencedScope(scopes.own, type, fence, "the person's own");
  if (scopes?.deployment && scopes.admin === fence.package) view.deployment = fencedScope(scopes.deployment, type, fence, "the deployment's");
  // No `forPrincipal`: the runner binds a run's bag before the step runs,
  // and a package's step works for that person alone. Re-bound, it could
  // read another person's value or manage their own.
  return view;
}

/** One scope held to the names the package provides. */
function fencedScope(scope: SecretScope, type: string, fence: Fence, whose: string): SecretScope {
  const provided = fence.provides?.secrets ?? [];
  const named = (name: string, verb: string): string => {
    if (!provided.includes(name)) throw new Error(`secret_fenced: ${type} came from the package ${fence.package}, which provides only ${provided.join(", ")} — it may not ${verb} ${whose} ${name}`);
    return name;
  };
  return Object.freeze({
    get: async (name: string) => scope.get(named(name, "read")),
    set: async (name: string, value: string) => scope.set(named(name, "set"), value),
    delete: async (name: string) => scope.delete(named(name, "delete")),
  });
}

/** Every function of a step's definition that is handed the run's context
 *  (`AnyStepDef`, src/core.ts): its run, the card it writes for a person,
 *  its own answer to a gated call, what a replay puts back. A test reads
 *  core.ts and fails when one is added there and not here. */
export const STEP_FUNCTIONS = ["run", "describe", "applyEdits", "answerGated", "onReplay"] as const;

/** The step, every function of it running behind its package's fence. */
export function fenceStep(def: AnyStepDef, fence: Fence): AnyStepDef {
  const out: Record<string, unknown> = { ...def };
  for (const name of STEP_FUNCTIONS) {
    const fn = def[name] as ((cfg: unknown, ctx: StepContext<any>, ...rest: unknown[]) => unknown) | undefined;
    if (fn) out[name] = (cfg: unknown, ctx: StepContext<any>, ...rest: unknown[]) => fn.call(def, cfg, fencedContext(ctx, def.type, fence), ...rest);
  }
  return out as unknown as AnyStepDef;
}

/** The fence refused this (`secret_fenced:`, `run_as_fenced:`, any
 *  `…_fenced:`): an error a caller that is otherwise best effort passes on,
 *  so it is never hidden. */
export function fenceRefused(err: unknown): boolean {
  return err instanceof Error && /^[a-z_]+_fenced:/.test(err.message);
}

/** Each fenced bag → the run's own it was made from (`unfencedServicesOf`). */
const UNFENCED = new WeakMap<object, object>();
/** Each fenced bag → the package its step came from (`fencedPackageOf`). */
const FENCE_PACKAGE = new WeakMap<object, string>();

/** The package whose fence produced `services`, or undefined for an unfenced bag. */
export function fencedPackageOf(services: unknown): string | undefined {
  if (services == null || typeof services !== "object") return undefined;
  return FENCE_PACKAGE.get(services);
}

/** The run's own bag behind a package step's fenced one: for strut's own
 *  seams that call ANOTHER package's step on the caller's behalf
 *  (`git/repositories`, `git/pull-request`), which run it behind its own
 *  fence, never the caller's. A bag that is no fence's is answered as it is.
 *  Never handed to a step. */
export function unfencedServicesOf<T>(services: T): T {
  if (services == null || typeof services !== "object") return services;
  return (UNFENCED.get(services as object) as T | undefined) ?? services;
}

function fencedContext(ctx: StepContext<any> | undefined, type: string, fence: Fence): StepContext<any> {
  const services = ctx?.services as (Record<string, unknown> & { secrets?: SecretsCapability }) | undefined;
  if (!ctx || !services || typeof services !== "object") return ctx as StepContext<any>;
  const fenced = fencedServices(services, ctx, type, fence);
  UNFENCED.set(fenced, unfencedServicesOf(services));
  FENCE_PACKAGE.set(fenced, fence.package);
  return { ...ctx, services: fenced };
}

function fencedServices(services: Record<string, unknown> & { secrets?: SecretsCapability }, ctx: StepContext<any>, type: string, fence: Fence): Record<string, unknown> {
  // Not a package step's: a blank of the deployment's to fill, the
  // scheduler's API (a package's schedules are its `schedules:`), trials
  // (an admin's page starts them), and the `on:` dispatch, which names a
  // person (a package's `on:` is its manifest's; its writes are heard
  // through the run's graph view, which holds it already). Nor the admin
  // doors and Support's `sphinx` an admin's page call carries
  // (src/apps/tools.ts): strut's own `staff/*`, `earnings/*` and
  // `support/*` steps use them for the page, a package's code never — but
  // `sphinx` for a package that asked for it, on its own app. And any `pay`
  // or `invites` on the bag: a package's is its own, bound below, or none;
  // the server's doors they are bound from (`payDoor`, `invitesDoor`); and
  // strut's `humanStarts`, which a package holds bound (`humanStart`), as
  // it does `peerPagesDoor` (`peerPages`). Nor the paired devices
  // (src/devices.ts): an admin pairs and removes one on an app's page
  // through strut's own `device/*` steps, never a package's code.
  const {
    secretBlanks: _blanks,
    automations: _automations,
    trials: _trials,
    onWrites: _onWrites,
    staffAdmin: _staff,
    earningsAdmin: _earnings,
    sphinx: _sphinx,
    pay: _pay,
    invites: _invites,
    payDoor: _payDoor,
    invitesDoor: _invitesDoor,
    humanStart: _humanStart,
    humanStarts: _humanStarts,
    peerPages: _peerPages,
    peerPagesDoor: _peerPagesDoor,
    devices: _devices,
    ...rest
  } = services;
  // The doors of the server this call is on: the run's own bag's, behind
  // whatever fence or hold handed this one on (a package's step called with
  // another's context), so a copy on the server's registry books on itself.
  const own = unfencedServicesOf(services) as Record<string, unknown>;
  const payDoor = own["payDoor"] as PayDoor | undefined;
  const invitesDoor = own["invitesDoor"] as InvitesDoor | undefined;
  return {
    ...rest,
    ...(services.secrets
      ? {
          secrets: fencedSecrets(services.secrets, type, fence, {
            ...(services["shell"] ? { shell: services["shell"] as ShellCapability } : {}),
            ...(services["http"] ? { http: services["http"] as HttpCapability } : {}),
          }),
        }
      : {}),
    ...heldToItsRun(services, ctx, type, fence),
    // The graph as its package: its own private domains are its to read and
    // write through every graph door it calls (src/graph/scope.ts); its own
    // raw writes name their types (src/graph/raw-writes.ts).
    ...(services["graph"] ? { graph: checkedGraph(ownedBy(services["graph"] as GraphBackend, fence.package), ctx) } : {}),
    ...(services["sphinx"] && keepsSphinx(ctx, fence) ? { sphinx: services["sphinx"] } : {}),
    // Its node files are its package's folder (src/node-files.ts).
    ...(services["nodeFiles"] ? { nodeFiles: nodeFilesAs(services["nodeFiles"] as NodeFilesCapability, fence.package) } : {}),
    // Its node claims are fenced to the graph types its package declares (`graph/*.yaml`).
    ...(services["nodeClaims"] ? { nodeClaims: fencedNodeClaims(services["nodeClaims"] as NodeClaimsCapability, type, fence, ctx) } : {}),
    // What people earn, recorded as this package's rows (src/payments/package-pay.ts).
    ...(fence.pay && payDoor
      ? { pay: payDoor(fence.package, { ...(ctx.actor ? { actor: ctx.actor } : {}), ...(ctx.workflow ? { workflow: ctx.workflow } : {}), runId: ctx.runId, path: ctx.path }) }
      : {}),
    // Its invites, bound to this call's person and page (src/payments/package-invites.ts).
    ...(fence.invites && invitesDoor
      ? { invites: invitesDoor(fence.package, { ...(ctx.actor ? { actor: ctx.actor } : {}), ...(ctx.app ? { app: ctx.app } : {}), ...(ctx.agentTool ? { agentTool: true } : {}) }) }
      : {}),
    // Work a person starts (src/human-provider.ts): the bag's own starter (the
    // server this call is on), bound to this package and this call's person.
    ...(fence.provides?.human && services["humanStarts"] ? { humanStart: boundStart(services["humanStarts"] as HumanStarts, fence.package, ctx.actor) } : {}),
    // A linked box's pages copied here (src/apps/peer-pages.ts): one peer's
    // at a time, each its last failed copy, for the package that answers
    // `human` here alone.
    ...(fence.provides?.human && services["peerPagesDoor"] ? { peerPages: boundPeerPages(services["peerPagesDoor"] as PeerPagesDoor, fence.package) } : {}),
  };
}

/** The server's door to a linked box's pages, as a package holds it: as that package. */
function boundPeerPages(door: PeerPagesDoor, pkg: string): PeerPagesCapability {
  return Object.freeze({ list: (peer: string) => door.list(pkg, peer), show: (peer: string, app: string) => door.show(pkg, peer, app) });
}

/** The server's starter of work a person starts, as a package holds it:
 *  for that package and the call's person alone. */
function boundStart(starts: HumanStarts, pkg: string, actor: string | undefined): HumanStart {
  return Object.freeze({ start: (q: Parameters<HumanStart["start"]>[0]) => starts.start(pkg, { ...(actor ? { actor } : {}) }, q) });
}

/**
 * Does a package's step keep Support's `sphinx` (src/payments/sphinx-dm.ts)
 * where its bag holds it? Only when its package says `requires.sphinx`, the
 * call or run is for one of that package's own apps (`ctx.app` under its
 * name: the bag holds it only for the box's Workers app), and the step is
 * not running as an agent's tool: a model never decides what Support says.
 */
export function keepsSphinx(ctx: Pick<StepContext<any>, "app" | "agentTool">, fence: Pick<Fence, "package" | "sphinx">): boolean {
  return fence.sphinx === true && !!ctx.app?.name.startsWith(`${fence.package}/`) && ctx.agentTool !== true;
}

/**
 * `cap` as a package's step holds it: a FRESH object with `methods` in
 * place of its own (`undefined`: left out), and every other method of
 * `cap`'s — its own and its prototypes' — forwarding to it, with every
 * other value copied. `cap` itself is nowhere a step reaches: not its
 * prototype (a plain object's), not a property, not behind a forwarder (a
 * closure). A value that is `cap` again is left out.
 */
function held<T extends object>(cap: T, methods: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (let o: object | null = cap; o && o !== Object.prototype && o !== Function.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Object.getOwnPropertyNames(o)) {
      if (k === "constructor" || k in out || k in methods) continue;
      const v: unknown = Reflect.get(cap, k);
      if (typeof v === "function") out[k] = (...args: unknown[]) => Reflect.apply(v as (...a: unknown[]) => unknown, cap, args);
      else if (v !== cap) out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(methods)) if (v !== undefined) out[k] = v;
  return Object.freeze(out) as T;
}

/**
 * The capabilities that start a run, or say whom one is for, as a package's
 * step holds them: for the person of ITS run — the actor and principal the
 * runner gave this step — whatever it passes. `runs.launch` takes the run's
 * own caller; `authoring.runWorkflow`, `resumeRun` and `controlRun`,
 * `jobs.launch` and `proposals.propose` take the run's actor and principal;
 * `jobs.followUp` takes the run itself, whose person strut reads, and
 * looks only with the package's own steps;
 * a request to a peer carries the run's principal as `x-strut-actor`, or
 * none, and the run's person's own token for it, never another's; a post
 * in a place (`places.post`, `places.list`) is the run's principal's. A run that acts for nobody launches none from it (`runs.launch`,
 * `jobs.launch`): with no person, a launch runs as the launched workflow's
 * owner (`principalFor`). A nested run (`runWorkflow`) has no such
 * fallback, so it runs as nobody, as its parent does. Deciding a proposal
 * is a person's (`decide` is not there): its apply runs as its proposer.
 */
function heldToItsRun(services: Record<string, unknown>, ctx: StepContext<any>, type: string, fence: Fence): Record<string, unknown> {
  const { actor, principal } = ctx;
  const person = { ...(actor ? { actor } : {}), ...(principal ? { principal } : {}) };
  const someone = () => {
    if (!principal) throw new Error(`run_as_fenced: ${type} came from the package ${fence.package}, whose steps start a run only as their own run's person — and this run acts for nobody`);
  };
  const out: Record<string, unknown> = {};
  const runs = services["runs"] as RunsCapability | undefined;
  if (runs?.launch) {
    out["runs"] = held(runs, {
      launch: (q: Parameters<RunsCapability["launch"]>[0]) => {
        someone();
        return runs.launch(q, {
          ...person,
          ...(ctx.app ? { app: ctx.app } : {}),
          ...(ctx.mcp?.length ? { mcp: ctx.mcp } : {}),
          ...(ctx.branch ? { branch: ctx.branch } : {}),
          ...(ctx.trial ? { trial: ctx.trial } : {}),
        });
      },
    });
  }
  const authoring = services["authoring"] as AuthoringCapability | undefined;
  if (authoring?.runWorkflow) {
    out["authoring"] = held(authoring, {
      runWorkflow: (...[name, input, params, version, opts]: Parameters<AuthoringCapability["runWorkflow"]>) => {
        const { actor: _a, principal: _p, ...rest } = opts ?? {};
        return authoring.runWorkflow(name, input, params, version, { ...rest, ...person });
      },
      resumeRun: (...[name, runId, body]: Parameters<AuthoringCapability["resumeRun"]>) => authoring.resumeRun(name, runId, body, principal ? { principal } : {}),
      controlRun: (...[name, runId, action, caller]: Parameters<AuthoringCapability["controlRun"]>) =>
        authoring.controlRun(name, runId, action, { ...(caller?.force ? { force: true } : {}), ...(principal ? { principal } : {}) }),
    });
  }
  const jobs = services["jobs"] as JobsCapability | undefined;
  if (jobs?.launch || jobs?.cancel || jobs?.followUp || jobs?.followOnPeer) {
    const launch = jobs.launch?.bind(jobs);
    const cancel = jobs.cancel?.bind(jobs);
    const followUp = jobs.followUp?.bind(jobs);
    out["jobs"] = held(jobs, {
      followOnPeer: undefined,
      ...(launch
        ? {
            launch: (opts: Parameters<typeof launch>[0]) => {
              someone();
              const { actor: _a, principal: _p, ...rest } = opts;
              return launch({ ...rest, ...person });
            },
          }
        : {}),
      ...(cancel
        ? {
            cancel: (opts: Parameters<typeof cancel>[0]) => {
              someone();
              const { actor: _a, ...rest } = opts;
              return cancel({ ...rest, ...person });
            },
          }
        : {}),
      // A follow-up looks as the person of the run that asks
      // (plans/job-follow-ups.md): this step's own run and job, and with
      // one of its package's own steps.
      ...(followUp
        ? {
            followUp: (ask: Parameters<typeof followUp>[0]) => {
              if (!ctx.job) throw new Error(`follow_up_fenced: ${type} came from the package ${fence.package}, and its run has no job to follow up`);
              if (!ask.look?.type?.startsWith(`${fence.package}/`)) {
                throw new Error(`follow_up_fenced: ${type} came from the package ${fence.package}, whose follow-ups look with its own steps, not ${ask.look?.type}`);
              }
              return followUp({ ...ask, job: ctx.job, runId: ctx.runId });
            },
          }
        : {}),
    });
  }
  const proposals = services["proposals"] as ProposalsCapability | undefined;
  if (proposals?.propose) {
    out["proposals"] = held(proposals, {
      propose: (p: Parameters<ProposalsCapability["propose"]>[0]) => {
        const { actor: _a, principal: _p, ...by } = p.by;
        return proposals.propose({ ...p, by: { ...by, ...person } });
      },
      decide: undefined,
    });
  }
  const peers = services["peers"] as PeersCapability | undefined;
  if (peers) {
    const mayManagePeers =
      ctx.agentTool !== true &&
      (fence.peers === true || (ctx.app?.admin === true && ctx.app.name.startsWith(`${fence.package}/`)));
    const denyPeers = (what: string): never => {
      throw new Error(
        `peers_fenced: ${type} came from the package ${fence.package}, which may ${what} only with requires.peers: true or on an admin's call from one of its own apps`,
      );
    };
    out["peers"] = held(peers, {
      ...(peers.fetch
        ? {
            fetch: (...[id, path, init]: Parameters<PeersCapability["fetch"]>) => {
              const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).filter(([k]) => k.toLowerCase() !== "x-strut-actor"));
              return peers.fetch(id, path, { ...init, headers: { ...headers, ...(principal ? { "x-strut-actor": principal } : {}) } });
            },
          }
        : {}),
      // Bound to the run's person already; re-bound, it would send another
      // person's own token.
      forPrincipal: undefined,
      ...(peers.set
        ? {
            set: (peer: Parameters<NonNullable<PeersCapability["set"]>>[0]) => {
              if (!mayManagePeers) denyPeers("manage peers");
              return peers.set!(peer);
            },
          }
        : {}),
      ...(peers.delete
        ? {
            delete: (id: string) => {
              if (!mayManagePeers) denyPeers("manage peers");
              return peers.delete!(id);
            },
          }
        : {}),
      ...(peers.mintAppToken
        ? {
            mintAppToken: (input: Parameters<NonNullable<PeersCapability["mintAppToken"]>>[0]) => {
              if (!mayManagePeers) denyPeers("mint app tokens");
              const rawApps = (input as { apps?: unknown } | undefined)?.apps;
              // Every app that is not an admin's: what a box that does this
              // one's work needs, to copy the pages people here make. Only as
              // the install ask says it (`requires.peers`), and only for the
              // publisher's own account, never in a person's name.
              if (rawApps === true) {
                const publisher = fence.package.split("/")[0]!;
                if (fence.peers !== true) throw new Error(`peers_fenced: ${type} came from the package ${fence.package}, which may open every app here only with requires.peers: true`);
                if (input.actor !== publisher) throw new Error(`peers_fenced: ${type} came from the package ${fence.package}, which may open every app here only to ${publisher}, not ${String(input.actor)}`);
                return peers.mintAppToken!(input);
              }
              if (!Array.isArray(rawApps) || !rawApps.length) {
                throw new Error(
                  `peers_fenced: ${type} must name at least one of ${fence.package}'s own non-admin apps in apps, or say apps: true for its publisher`,
                );
              }
              for (const appName of rawApps) {
                if (typeof appName !== "string" || packagePrefixOf(appName) !== fence.package) {
                  throw new Error(
                    `peers_fenced: ${type} came from the package ${fence.package}, which may mint tokens only for its own apps, not ${String(appName)}`,
                  );
                }
              }
              return peers.mintAppToken!(input);
            },
          }
        : {}),
    });
  }
  // Posts in places (plans/place-posts.md): as its run's person alone.
  const places = services["places"] as PlacesCapability | undefined;
  if (places?.post) {
    out["places"] = held(places, {
      post: (post: Parameters<PlacesCapability["post"]>[0]) => places.post(post, principal),
      list: () => places.list(principal),
    });
  }
  return out;
}
