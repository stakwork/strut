/**
 * A package's own images (plans/package-images.md §2): containers a package
 * names in `requires.images`, each a host on strut's network. strut never
 * starts one (it holds no Docker socket); whatever runs the box does, on an
 * admin's word (Stadeum's Packages page). strut tells whether each answers,
 * and registers an image's MCP server once it does:
 *
 *   `{ name: mcp.as ?? name, url: http://<name>:<port><path>, tokenSecret: mcp.token }`
 *
 * at the install, at boot, and once a minute while one is not yet
 * registered, so it needs no second install. `as: browser` makes it the
 * browser a run's page opens on (`RunBrowser`, src/browser/mcp.ts), and
 * only a server that lists Browser MCP's tools is taken for that. A
 * registration a person made under the same name for another server is
 * left alone. One that stops answering stays registered: its calls fail
 * and say so (§Open 2). Uninstalling the package, or a release that no
 * longer declares an image, lets go of what it registered, unless another
 * installed package declares the same server.
 */
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { SecretsCapability } from "../capabilities.js";
import type { McpRegistry } from "../mcp-registry.js";
import { listServerTools } from "../mcp-servers.js";
import { BROWSER_MCP_SERVER, BROWSER_MCP_TOOLS } from "../browser/mcp.js";
import type { DeclaredImage } from "./format.js";

type WithMcp = DeclaredImage & { mcp: NonNullable<DeclaredImage["mcp"]> };
const hasMcp = (img: DeclaredImage): img is WithMcp => !!img.mcp;

/** Where strut reaches an image's MCP server. */
export const mcpUrlOf = (img: WithMcp): string => `http://${img.name}:${img.mcp.port}${img.mcp.path}`;

/** The name an image's MCP server is registered under. */
export const serverNameOf = (img: WithMcp): string => img.mcp.as ?? img.name;

/** Settles to `fallback` after `ms`, whatever `work` does. */
async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), ms)));
  try {
    return await Promise.race([work.catch(() => fallback), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Does an MCP server at `url` answer `token`, listing every tool `needs`
 *  names? Never throws: a host that is not there, a refused token or a
 *  slow answer is a no. */
export async function answersAsMcp(url: string, token: string, needs: readonly string[] = [], timeoutMs = 3_000): Promise<boolean> {
  const listed = listServerTools({ name: "probe", url, token }).then(async ({ client, tools }) => {
    await client.close().catch(() => {});
    return needs.every((t) => tools.some((tool) => tool.name === t));
  });
  return within(listed, timeoutMs, false);
}

/** How strut asks whether an image answers (tests inject their own). */
export type ImageProbe = (img: DeclaredImage, token: string | undefined) => Promise<boolean>;

/** Does the image answer on strut's network: its MCP server lists its
 *  tools for its token (Browser MCP's, when it is to be the browser), or,
 *  with no MCP, its name resolves (Docker's DNS names only a container
 *  that is there). */
export const probeImage: ImageProbe = async (img, token) => {
  if (!hasMcp(img)) return within(lookup(img.name).then(() => true), 3_000, false);
  if (!token) return false;
  return answersAsMcp(mcpUrlOf(img), token, serverNameOf(img) === BROWSER_MCP_SERVER ? BROWSER_MCP_TOOLS : []);
};

export interface ImageWatchDeps {
  registry: McpRegistry;
  /** The deployment's secrets: an image's token is the box's, not a person's. */
  secrets: () => SecretsCapability | undefined;
  probe?: ImageProbe;
  /** How often a server not yet registered is asked again (60 s). */
  everyMs?: number;
  /** How long an answer is kept for `missing` (30 s). */
  keepMs?: number;
}

export interface ImageWatch {
  /** A package's images as its release declares them: registers each MCP
   *  server that answers, and keeps asking for the rest. Resolves to the
   *  servers it registered just now (not those already registered). */
  adopt(pkg: string, images: readonly DeclaredImage[]): Promise<string[]>;
  /** The package is gone: removes what its images registered, unless
   *  another package declares the same server. */
  release(pkg: string): Promise<void>;
  /** Of these images, the names that do not answer. */
  missing(images: readonly DeclaredImage[]): Promise<string[]>;
  /** One pass over what is not registered yet (the timer's). */
  sweep(): Promise<string[]>;
  close(): void;
}

export function watchImages(deps: ImageWatchDeps): ImageWatch {
  const probe = deps.probe ?? probeImage;
  const everyMs = deps.everyMs ?? 60_000;
  const keepMs = deps.keepMs ?? 30_000;
  /** Each package's declared images, as its release has them. */
  const declared = new Map<string, readonly DeclaredImage[]>();
  /** An image's last answer, by name and image. */
  const answered = new Map<string, { at: number; ok: boolean }>();
  /** Images whose server is not registered yet: the timer runs while there are any. */
  const pending = new Set<WithMcp>();
  let timer: ReturnType<typeof setInterval> | undefined;

  const tokenOf = async (img: DeclaredImage): Promise<string | undefined> =>
    img.mcp ? ((await deps.secrets()?.get(img.mcp.token).catch(() => undefined)) || undefined) : undefined;

  /** Does it answer: a kept answer when it is recent (only a yes, when
   *  `fresh`, so a registration never waits on an old no). */
  const answers = async (img: DeclaredImage, fresh = false): Promise<boolean> => {
    const token = await tokenOf(img);
    // A new token is a new question: the answer to the old one says nothing.
    const key = `${img.name} ${img.image} ${token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : "-"}`;
    const known = answered.get(key);
    if (known && Date.now() - known.at < keepMs && (known.ok || !fresh)) return known.ok;
    const ok = await probe(img, token).catch(() => false);
    answered.set(key, { at: Date.now(), ok });
    return ok;
  };

  /** Every URL a declared image serves at: a registration at one of them is this watch's. */
  const urlsDeclared = (): Set<string> => new Set([...declared.values()].flat().filter(hasMcp).map(mcpUrlOf));

  /** Registers the image's server when it answers: `put` now, `there`
   *  already, `waiting` while it does not answer (asked again later), or
   *  `theirs` when the name is a person's registration for another server. */
  const tryOne = async (img: WithMcp, ours: Set<string>): Promise<"put" | "there" | "waiting" | "theirs"> => {
    const name = serverNameOf(img);
    const url = mcpUrlOf(img);
    const now = await deps.registry.get(name);
    if (now?.url === url) return "there";
    if (now && !ours.has(now.url)) return "theirs";
    if (!(await answers(img, true))) return "waiting";
    await deps.registry.put({ name, url, tokenSecret: img.mcp.token });
    return "put";
  };

  /** Removes the registrations of images no package declares any more. */
  const letGo = async (images: readonly WithMcp[]) => {
    const still = urlsDeclared();
    for (const img of images) {
      const url = mcpUrlOf(img);
      if (still.has(url)) continue;
      if ((await deps.registry.get(serverNameOf(img)))?.url === url) await deps.registry.remove(serverNameOf(img));
    }
  };

  const schedule = () => {
    if (pending.size && !timer) {
      timer = setInterval(() => void sweep().catch(() => {}), everyMs);
      timer.unref?.();
    } else if (!pending.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const sweep = async (): Promise<string[]> => {
    const ours = urlsDeclared();
    const registered: string[] = [];
    for (const img of [...pending]) {
      const done = await tryOne(img, ours).catch(() => "waiting" as const);
      if (done === "waiting") continue;
      pending.delete(img);
      if (done === "put") registered.push(serverNameOf(img));
    }
    schedule();
    return registered;
  };

  return {
    async adopt(pkg, images) {
      // Its earlier release's servers are its own too, so an update that
      // moves a port replaces the registration rather than leaving it.
      const ours = new Set([...urlsDeclared(), ...images.filter(hasMcp).map(mcpUrlOf)]);
      const before = declared.get(pkg) ?? [];
      for (const img of pending) if (before.includes(img)) pending.delete(img);
      declared.set(pkg, images);
      const registered: string[] = [];
      for (const img of images.filter(hasMcp)) {
        const done = await tryOne(img, ours).catch(() => "waiting" as const);
        if (done === "waiting") pending.add(img);
        else if (done === "put") registered.push(serverNameOf(img));
      }
      // What the earlier release declared and this one does not.
      await letGo(before.filter(hasMcp));
      schedule();
      return registered;
    },
    async release(pkg) {
      const gone = declared.get(pkg) ?? [];
      declared.delete(pkg);
      for (const img of pending) if (gone.includes(img)) pending.delete(img);
      await letGo(gone.filter(hasMcp));
      schedule();
    },
    async missing(images) {
      const out: string[] = [];
      for (const img of images) if (!(await answers(img))) out.push(img.name);
      return out.sort();
    },
    sweep,
    close() {
      pending.clear();
      schedule();
    },
  };
}
