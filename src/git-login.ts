/**
 * THE MACHINE'S OWN GIT LOGIN, on a person's own machine (`STRUT_GIT_LOCAL`):
 * the credential git itself would use for a host, as `git credential fill`
 * answers it from the helpers that person set up — the keychain, `gh auth
 * setup-git`, glab, Git Credential Manager, a `store`. Every forge's tooling
 * answers git's credential protocol, so strut names no forge and no tool.
 *
 * What it is for: a forge's API (a pull request's checks, a merge) needs the
 * token itself, where git reads its own setup. So on a person's own machine a
 * secret that serves a git host and has no value is read as this
 * (`hideSecrets`, src/capabilities.ts). Git itself is not handed it: with no
 * saved token, git keeps the machine's whole setup — its helpers, ~/.netrc,
 * ssh, its config (`gitAccess`, src/steps/lib/git/_shared.ts).
 *
 * Never a prompt: no terminal, no askpass, and a helper that would ask
 * (a manager's sign-in window) is told not to. Read again at most once a
 * minute for a host, one read at a time.
 */
import { runProcess, startLocal, type ProcessRequest, type ProcessResult } from "./shell.js";

/** The machine's login for a host (`github.com`, `git.acme.com:3000`), or undefined. */
export type MachineLogin = (host: string) => Promise<string | undefined>;

/** How long a host's answer, or its lack of one, is kept. */
const KEEP_MS = 60_000;

/** A read over `run` (the machine's git; a test's own). */
export function machineLogin(run: (req: ProcessRequest) => Promise<ProcessResult> = (req) => runProcess(req, startLocal), keepMs = KEEP_MS, now: () => number = Date.now): MachineLogin {
  const kept = new Map<string, { at: number; login: Promise<string | undefined> }>();
  return (host) => {
    const had = kept.get(host);
    if (had && now() - had.at < keepMs) return had.login;
    const login = run({
      cmd: "git",
      args: ["-c", "credential.interactive=false", "credential", "fill"],
      cwd: "/",
      stdin: `protocol=https\nhost=${host}\n\n`,
      // An empty GIT_ASKPASS skips core.askPass and SSH_ASKPASS alike.
      env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "" },
      timeoutMs: 15_000,
    }).then(
      (r) => (r.code === 0 ? /^password=(.+)$/m.exec(r.stdout)?.[1] : undefined),
      () => undefined,
    );
    kept.set(host, { at: now(), login });
    return login;
  };
}

/** This machine's: what `STRUT_GIT_LOCAL=1` reads. */
export const machineGitLogin: MachineLogin = machineLogin();

/** On a person's own machine, `true` reads this machine's login
 *  (`machineGitLogin`); a test hands in its own read. */
export type GitLocal = boolean | MachineLogin;

export const loginOf = (local: GitLocal | undefined): MachineLogin | undefined => (local === true ? machineGitLogin : local || undefined);
