/**
 * The launcher container's own settings (plans/agent-containers.md §3), read
 * from its environment and from Docker's word on the container it runs in:
 * a sandbox gets the image this launcher runs and the volume strut's data is
 * in, so an update moves both and neither is named twice.
 * docs/agent-launcher.md "The launcher container".
 */

import { hostname } from "node:os";
import { resolve } from "node:path";
import { docker } from "./docker.js";
import { launcherMode, launcherSettings } from "./runs.js";
import type { LauncherSettings } from "./shape.js";

/** What Docker says of this container that the settings need. */
interface Self {
  /** The image's id, so a tag that moves on changes nothing here. */
  Image: string;
  Mounts: Array<{ Type: string; Name?: string; Source: string; Destination: string }>;
}

/** Where to listen, and what every sandbox is made from. */
export async function containerSettings(env: NodeJS.ProcessEnv, self: () => Promise<Self> = thisContainer(env)): Promise<{ path: string; settings: LauncherSettings }> {
  const path = launcherMode(env);
  if (!path.startsWith("/")) throw new Error("STRUT_AGENT_LAUNCHER must be the path of the socket to listen on, the same as strut's");
  const url = env["STRUT_SANDBOX_STRUT_URL"]?.trim();
  if (!url) throw new Error("STRUT_SANDBOX_STRUT_URL is where a sandbox reaches strut on the sandboxes' network, e.g. http://strut:3000: a sandbox reaches that and the internet alone");
  const at = new URL(url);

  // The sandboxes' network, and the prefix of the agent programs' volumes:
  // one name, so two boxes on one Docker keep both apart.
  const network = env["STRUT_SANDBOX_NETWORK"]?.trim() || "strut-agents";
  const dataDir = resolve(env["STRUT_WORKSPACE"] ?? "./workspace");
  const { Image, Mounts } = await self();
  const mount = Mounts.filter((m) => dataDir === m.Destination || dataDir.startsWith(`${m.Destination}/`)).sort((a, b) => b.Destination.length - a.Destination.length)[0];
  if (!mount) throw new Error(`strut's data folder ${dataDir} is not on a volume of this container: mount strut's own at the path strut has it`);
  if (mount.Type !== "volume" && mount.Source !== mount.Destination) throw new Error(`${mount.Destination} is the host's ${mount.Source}: a sandbox mounts strut's folders at one path, so use a volume, or a folder at the same path on the host`);

  return {
    path,
    settings: {
      ...launcherSettings(dataDir, env),
      image: env["STRUT_SANDBOX_IMAGE"]?.trim() || Image,
      network,
      agentsVolume: network,
      strut: { host: at.hostname, port: Number(at.port) || (at.protocol === "https:" ? 443 : 80) },
      ...(mount.Type === "volume" && mount.Name ? { dataVolume: { name: mount.Name, at: mount.Destination } } : {}),
    },
  };
}

/** Docker's word on the container this process is in: its host name is the
 *  container's id unless the deployment gives it another. */
const thisContainer = (env: NodeJS.ProcessEnv) => async () => {
  try {
    return await docker(launcherSettings("/", env).socketPath).call<Self>("GET", `/containers/${hostname()}/json`);
  } catch (e) {
    throw new Error(`Docker doesn't say what container this is (${e instanceof Error ? e.message : String(e)}): the launcher runs in one with Docker's socket mounted and no hostname of its own`);
  }
};
