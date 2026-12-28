/**
 * What a sandbox may be (plans/agent-containers.md §2.1, §3): the body of
 * Docker's container create, built from a run, its job and its person, and
 * the check every body passes before it reaches Docker. Pure: no Docker, no
 * disk, no environment. docs/agent-launcher.md.
 *
 * The check reads the body Docker would get, not the request, so nothing
 * reaches Docker that it did not pass: an unknown key anywhere is refused,
 * which is how "no privileged flag, no Docker socket, nothing else" holds.
 */

import { createHash } from "node:crypto";
import { posix } from "node:path";
import { encodeId } from "../session-store.js";
import { AGENTS, AGENTS_MANIFEST, agentsSet, type AgentsManifest } from "./agents.js";

export { AGENTS };

/** What the launcher is told by whoever builds it. It reads nothing else:
 *  no environment variable, no file. */
export interface LauncherSettings {
  /** Docker's API socket, e.g. `/var/run/docker.sock`. */
  socketPath: string;
  /** strut's own image (Decided 5): every sandbox runs it. */
  image: string;
  /** The network every sandbox joins (`strut-agents` on a shared box). */
  network: string;
  /** The same for every sandbox. `memory` in bytes; `cpus` may be a fraction. */
  limits: { pids: number; memory: number; cpus: number };
  /** Docker's runtime for sandboxes, e.g. `runsc` for gVisor. Absent: Docker's own. */
  runtime?: string;
  /** strut's data folder: the run's folder is `<dataDir>/artifacts/<run>`,
   *  its socket folder `<dataDir>/sandboxes/<run>`, a job's
   *  `<dataDir>/jobs/<encoded job>`. */
  dataDir: string;
  /** The custom steps folder, mounted read-only: `<dataDir>/steps`, which
   *  holds the active steps and the pinned versions on every workspace. */
  stepsDir: string;
  /** Where strut answers a sandbox, by its name on `network` (`strut`,
   *  3000). Set: every sandbox gets the network walls (./walls.ts), so it
   *  reaches this, the internet and nothing else. Absent (a laptop): what
   *  Docker's network lets through. */
  strut?: { host: string; port: number };
  /** The agent programs volumes' prefix (`strut-agents`): a set of pins is
   *  the volume `<prefix>-<set>` (`agentsVolumeName`), mounted read-only at
   *  `/opt/agents`. */
  agentsVolume: string;
  /** What the agent programs volume holds. Absent: strut's pins
   *  (`AGENTS_MANIFEST`, ./agents.ts). */
  agents?: AgentsManifest;
  /** Where Docker finds strut's folders (§2.3). Absent: they are real folders
   *  on Docker's host, bind-mounted (a laptop, strut not in Docker). Set: strut's
   *  data is the named volume `name`, mounted in strut's container at `at`, and
   *  each folder is a `volume-subpath` mount of it (Docker Engine 26+). */
  dataVolume?: { name: string; at: string };
}

/** Which sandbox: a run, the job it works under, the person it runs as. */
export interface SandboxRequest {
  /** The run's id: the run's folder and the sandbox's name. */
  run: string;
  /** The job's name as strut keeps it (`jobRoot` encodes it). */
  job?: string;
  /** Whose home folder to mount. Absent: a throwaway one, removed with the sandbox. */
  person?: string;
  /** Other jobs whose folders it mounts read-only, by name as `job`: the
   *  jobs the run's conversation started. */
  reads?: string[];
  /** A journey's throwaway strut (src/journeys/copy.ts), by its folder's name:
   *  its data folder is `<dataDir>/journeys/<copy>/data`, and the run's and
   *  the jobs' folders are under that one. */
  copy?: string;
}

/** The sandbox's user (§2.1): the image's `node` user. */
export const SANDBOX_USER = "1000:1000";
/** Where a home folder is mounted. The agent programs are at `AGENTS`. */
export const HOME = "/home/agent";
/** The label on what lives and goes with a sandbox (it, its throwaway home),
 *  for finding leftovers. A person's home is `strut.home` instead. */
export const LABEL = "strut.sandbox";

/** Docker names a run's sandbox after the run, so a run id must be a name
 *  Docker takes: a letter or digit, then letters, digits, `_ . -`. */
export const RUN_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const COPY_RE = /^[A-Za-z0-9_-]{1,64}$/;
const PERSON_HOME_RE = /^strut-home-[0-9a-f]{16}$/;

export const sandboxName = (run: string) => `strut-sandbox-${run}`;

/** The agent programs volume of these settings' set of pins (§2.5). */
export const agentsVolumeName = (s: LauncherSettings) => `${s.agentsVolume}-${agentsSet(s.agents ?? AGENTS_MANIFEST)}`;

/** A person's home folder volume (§2.4): `strut-home-<sha256(person), 16 hex>`. */
export function homeVolume(person: string): string {
  return `strut-home-${createHash("sha256").update(person).digest("hex").slice(0, 16)}`;
}

/** The home of a run with no person: its own, removed with the sandbox. A
 *  volume, not Docker's anonymous one, because an anonymous volume at a path
 *  the image lacks is root's, and the sandbox's user can't write to it. */
export const throwawayHome = (run: string) => `${sandboxName(run)}-home`;

/** Where the journeys' throwaway struts keep their data, one folder each. */
export const journeysDir = (dataDir: string) => `${dataDir}/journeys`;

/** The settings a request's folders are under: a journey's copy has a data
 *  folder of its own, and the custom steps folder of the strut it copies. */
export function settingsFor(req: Pick<SandboxRequest, "copy">, s: LauncherSettings): LauncherSettings {
  if (req.copy === undefined) return s;
  if (!COPY_RE.test(req.copy)) throw new Error(`sandbox refused: "${req.copy}" is not a journey's copy`);
  return { ...s, dataDir: `${journeysDir(s.dataDir)}/${req.copy}/data` };
}

/** The folders of strut's a sandbox mounts, at the paths strut has. Built
 *  with plain joins on purpose: a `..` stays in the path for the check to
 *  refuse, rather than being folded away. */
export function sandboxFolders(req: SandboxRequest, s: LauncherSettings) {
  return {
    run: `${s.dataDir}/artifacts/${req.run}`,
    sockets: `${s.dataDir}/sandboxes/${req.run}`,
    job: req.job === undefined ? undefined : `${s.dataDir}/jobs/${encodeId(req.job)}`,
    reads: (req.reads ?? []).map((j) => `${s.dataDir}/jobs/${encodeId(j)}`),
    steps: s.stepsDir,
  };
}

type Mount = Record<string, unknown>;

/** A folder of strut's, at the same path (§2.1), by bind or by subpath (§2.3). */
function folderMount(path: string, s: LauncherSettings, readOnly = false): Mount {
  const ro = readOnly ? { ReadOnly: true } : {};
  if (!s.dataVolume) return { Type: "bind", Source: path, Target: path, ...ro };
  return {
    Type: "volume",
    Source: s.dataVolume.name,
    Target: path,
    ...ro,
    VolumeOptions: { Subpath: posix.relative(s.dataVolume.at, path), NoCopy: true },
  };
}

/** The create call for a run's sandbox: its name, and the body
 *  `POST /containers/create` gets. What `docker run` in §2.1 says. */
export function sandboxCreate(req: SandboxRequest, s: LauncherSettings): { name: string; body: Record<string, unknown> } {
  const f = sandboxFolders(req, s);
  const home = req.person === undefined ? throwawayHome(req.run) : homeVolume(req.person);
  const mounts: Mount[] = [
    folderMount(f.run, s),
    folderMount(f.sockets, s),
    ...(f.job ? [folderMount(f.job, s)] : []),
    ...f.reads.map((r) => folderMount(r, s, true)),
    folderMount(f.steps, s, true),
    { Type: "volume", Source: home, Target: HOME, VolumeOptions: { NoCopy: true } },
    { Type: "volume", Source: agentsVolumeName(s), Target: AGENTS, ReadOnly: true },
  ];
  return {
    name: sandboxName(req.run),
    body: {
      Image: s.image,
      User: SANDBOX_USER,
      // `sleep infinity` straight under Docker's init, past the image's
      // entrypoint script (docker-entrypoint.sh would exec it anyway).
      Entrypoint: ["sleep", "infinity"],
      Env: [`HOME=${HOME}`],
      Labels: { [LABEL]: req.run },
      HostConfig: {
        Init: true,
        AutoRemove: true,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        PidsLimit: s.limits.pids,
        Memory: s.limits.memory,
        NanoCpus: Math.round(s.limits.cpus * 1e9),
        NetworkMode: s.network,
        Mounts: mounts,
        ...(s.runtime ? { Runtime: s.runtime } : {}),
      },
    },
  };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const extraKeys = (o: Record<string, unknown>, allowed: string[]) => Object.keys(o).filter((k) => !allowed.includes(k));

/** A job's folder name is one strut made: `encodeId`'s own output, so no
 *  `/`, and never `.` or `..`. */
function jobNameProblem(name: string): string | null {
  if (!name || name === "." || name === ".." || name.includes("/")) return `job folder "${name}" is not a job's name`;
  let decoded: string;
  try {
    decoded = decodeURIComponent(name);
  } catch {
    return `job folder "${name}" is not a job's name as strut encodes it`;
  }
  return encodeId(decoded) === name ? null : `job folder "${name}" is not a job's name as strut encodes it`;
}

/** Everything wrong with a create call for a sandbox, or `[]`. The ONE check
 *  (§3): strut's image, the sandbox's user, the given network, exactly the
 *  mounts of §2.1 for this run (other jobs' folders read-only), Docker's
 *  init, `sleep infinity`, every capability dropped, no new privileges, the
 *  limits, and nothing else. */
export function sandboxProblems(create: { name: string; body: unknown }, s: LauncherSettings): string[] {
  const problems: string[] = [];
  const no = (p: string) => problems.push(p);
  const body = create.body;
  if (!isRecord(body)) return ["the body is not an object"];

  const run = create.name.startsWith("strut-sandbox-") ? create.name.slice("strut-sandbox-".length) : "";
  if (!RUN_RE.test(run)) return [`"${create.name}" is not a run's sandbox name`];

  for (const k of extraKeys(body, ["Image", "User", "Entrypoint", "Env", "Labels", "HostConfig"])) no(`${k} is not allowed`);
  if (body["Image"] !== s.image) no(`image ${JSON.stringify(body["Image"])} is not strut's (${s.image})`);
  if (body["User"] !== SANDBOX_USER) no(`user ${JSON.stringify(body["User"])} is not the sandbox's (${SANDBOX_USER})`);
  if (!same(body["Entrypoint"], ["sleep", "infinity"])) no("it must run `sleep infinity`");
  if (!same(body["Env"], [`HOME=${HOME}`])) no(`its only variable is HOME=${HOME}`);
  if (!same(body["Labels"], { [LABEL]: run })) no(`its only label is ${LABEL}=${run}`);

  const hc = body["HostConfig"];
  if (!isRecord(hc)) return [...problems, "HostConfig is missing"];
  const fixed: Record<string, unknown> = {
    Init: true,
    AutoRemove: true,
    CapDrop: ["ALL"],
    SecurityOpt: ["no-new-privileges"],
    PidsLimit: s.limits.pids,
    Memory: s.limits.memory,
    NanoCpus: Math.round(s.limits.cpus * 1e9),
    NetworkMode: s.network,
    ...(s.runtime ? { Runtime: s.runtime } : {}),
  };
  for (const k of extraKeys(hc, [...Object.keys(fixed), "Mounts"])) no(`HostConfig.${k} is not allowed`);
  for (const [k, v] of Object.entries(fixed)) {
    if (!same(hc[k], v)) no(k === "NetworkMode" ? `network ${JSON.stringify(hc[k])} is not ${s.network}` : `HostConfig.${k} must be ${JSON.stringify(v)}`);
  }

  // ── the mounts: each one of §2.1's, at most once, the required ones present
  const mounts = hc["Mounts"];
  if (!Array.isArray(mounts)) return [...problems, "HostConfig.Mounts is missing"];
  const f = sandboxFolders({ run }, s);
  const homeOk = (src: unknown) => typeof src === "string" && (PERSON_HOME_RE.test(src) || src === throwawayHome(run));
  // What each target must be, exactly; null when the target is no sandbox's.
  // A job's folder is the run's own job (read-write, one at most) or one its
  // conversation started (`reads`: read-only, any number).
  const expected = (target: string, readOnly: boolean): { kind: string; mount: Mount } | { kind: string; problem: string } | null => {
    if (target === f.run) return { kind: "run's folder", mount: folderMount(target, s) };
    if (target === f.sockets) return { kind: "run's socket folder", mount: folderMount(target, s) };
    if (target === f.steps) return { kind: "custom steps folder", mount: folderMount(target, s, true) };
    if (posix.dirname(target) === `${s.dataDir}/jobs`) {
      const kind = readOnly ? `read-only job folder ${target}` : "job's folder";
      const problem = jobNameProblem(posix.basename(target));
      return problem ? { kind, problem } : { kind, mount: folderMount(target, s, readOnly) };
    }
    if (target === HOME) return { kind: "home folder", mount: { Type: "volume", Source: "", Target: HOME, VolumeOptions: { NoCopy: true } } };
    if (target === AGENTS) return { kind: "agent programs", mount: { Type: "volume", Source: agentsVolumeName(s), Target: AGENTS, ReadOnly: true } };
    return null;
  };
  const seen = new Set<string>();
  const targets = new Set<string>();
  for (const m of mounts) {
    const target = isRecord(m) ? m["Target"] : undefined;
    if (!isRecord(m) || typeof target !== "string" || !posix.isAbsolute(target) || posix.normalize(target) !== target) {
      // `<dataDir>/jobs/..` says what is wrong with it: the job's name.
      const job = typeof target === "string" && posix.dirname(target) === `${s.dataDir}/jobs` ? jobNameProblem(posix.basename(target)) : null;
      no(job ?? `mount target ${JSON.stringify(target)} is not a plain absolute path`);
      continue;
    }
    const want = expected(target, m["ReadOnly"] === true);
    if (!want) {
      no(`mount "${target}" is not one of a sandbox's`);
      continue;
    }
    if (targets.has(target)) no(`a second mount at "${target}"`);
    targets.add(target);
    if (seen.has(want.kind)) no(`a second ${want.kind}`);
    seen.add(want.kind);
    if ("problem" in want) no(want.problem);
    else if (want.kind === "home folder") {
      if (!homeOk(m["Source"]) || !same(m, { ...want.mount, Source: m["Source"] })) {
        no(`the home folder must be a person's home volume or ${throwawayHome(run)}, with volume-nocopy`);
      }
    } else if (!same(m, want.mount)) {
      const how = want.kind === "agent programs" ? `volume ${agentsVolumeName(s)}` : s.dataVolume ? `a subpath of volume ${s.dataVolume.name}` : "a bind of the same path";
      no(`the ${want.kind} must be ${how}${want.mount["ReadOnly"] ? ", read-only" : ""}, and nothing more`);
    }
  }
  for (const kind of ["run's folder", "run's socket folder", "custom steps folder", "home folder", "agent programs"]) {
    if (!seen.has(kind)) no(`the ${kind} is missing`);
  }
  return problems;
}

/** Why a program may not start in `cwd`, or null: it must be a plain
 *  absolute path inside one of the sandbox's mounted folders (§3). */
export function cwdProblem(cwd: string, folders: readonly string[]): string | null {
  if (!posix.isAbsolute(cwd) || posix.normalize(cwd) !== cwd) return `working directory "${cwd}" is not a plain absolute path`;
  return folders.some((f) => cwd === f || cwd.startsWith(`${f}/`)) ? null : `working directory "${cwd}" is not inside a mounted folder`;
}
