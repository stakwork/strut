import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpError, AUTH_REQUIRED } from "./_client.js";
import { folderOnPath, onPath } from "./_path.js";

/**
 * An agent the person is not signed in to (ACP's `auth_required`, -32000,
 * on session/new, session/load or session/prompt). strut never signs anyone
 * in and never handles a credential: the agent owns its login, and the turn
 * fails `sign_in:` with what the person runs to sign in themself.
 *
 * Checked 2026-12-08 against the pinned adapters, with no login found:
 * - Claude Code's lists its sign-ins only to a client that runs them in a
 *   terminal (`clientCapabilities.auth.terminal`, which acp/prompt sends):
 *   "Claude Subscription" and "Anthropic Console", each `type: "terminal"`
 *   with `args` for its own command line (`--cli auth login --claudeai`).
 *   Its session/new succeeds; session/prompt answers -32000.
 * - Codex's lists "API Key" (the client hands it a key) and "ChatGPT" (on
 *   `authenticate` it opens the browser itself), no terminal one; its
 *   session/new answers -32000. Its own `login` runs `codex`, so the
 *   command is Codex's CLI's.
 * - Antigravity (`agy acp` 1.6.2, checked 2026-12-28) lists three sign-ins
 *   and a terminal one (`agy acp --login`, which has the person paste a
 *   code); its session/new answers -32000. `agy login` opens the browser.
 */

/** A preset's own sign-in in a terminal, as its makers document it: the
 *  command shown when that program is on the agent's PATH. */
const CLI_SIGN_IN: Record<string, string[]> = {
  claude: ["claude", "auth", "login"],
  codex: ["codex", "login"],
  antigravity: ["agy", "login"],
};

/** strut's own folder. A desktop app can carry Node and npx in it (Jamie's
 *  `node/bin`), for a Mac that has none. */
const STRUT_DIR = fileURLToPath(new URL("../../../../", import.meta.url));

/** One of the agent's ACP auth methods (`initialize` → `authMethods`). A
 *  `terminal` one is the agent's own command line plus `args`, with `env`,
 *  run by the person in a terminal. */
export interface AuthMethod {
  id: string;
  name: string;
  description?: string | null;
  type?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface SignInMethod {
  id: string;
  name: string;
  /** What the person runs in a terminal: a terminal method's. */
  command?: string;
}

/** The turn's agent is not signed in: `sign_in: <title> is not signed in…`. */
export class SignInRequired extends Error {
  constructor(
    readonly agent: string,
    readonly title: string,
    readonly methods: SignInMethod[],
    /** The one command to show: the preset's CLI sign-in, else the first terminal method's. */
    readonly command?: string,
  ) {
    super(signInMessage(title, methods, command));
  }
}

export function isAuthRequired(e: unknown): boolean {
  return e instanceof AcpError && e.code === AUTH_REQUIRED;
}

/** The step's error: a person reads it as it is, and Jamie reads the title
 *  and the command (between backticks) out of it. */
export function signInMessage(title: string, methods: readonly SignInMethod[], command?: string): string {
  if (command) return `sign_in: ${title} is not signed in. Run \`${command}\` in a terminal, then try again.`;
  const names = methods.map((m) => m.name).filter(Boolean);
  return `sign_in: ${title} is not signed in. Sign in to it${names.length ? ` (${names.join(" or ")})` : ""}, then try again.`;
}

/** What the person runs for each method, and the one command to show.
 *  `line`: the agent's command line, as strut starts it; none in a sandbox,
 *  where nothing the person runs signs the agent in. `path`: its PATH.
 *  `strutDir`: strut's own folder (a test's). */
export function signInRequired(opts: { agent: string; title: string; line?: readonly string[]; methods: readonly AuthMethod[]; path?: string; strutDir?: string }): SignInRequired {
  const carried = opts.line && carriedFolder(opts.line[0]!, opts.path, opts.strutDir ?? STRUT_DIR);
  const methods: SignInMethod[] = opts.methods.map((m) => {
    const command = opts.line && m.type === "terminal" ? terminalCommand(opts.line, m, carried) : undefined;
    return { id: m.id, name: m.name, ...(command ? { command } : {}) };
  });
  const cli = opts.line && Object.hasOwn(CLI_SIGN_IN, opts.agent.trim()) ? CLI_SIGN_IN[opts.agent.trim()] : undefined;
  const command = cli && onPath(cli[0]!, opts.path) ? cli.join(" ") : methods.find((m) => m.command)?.command;
  return new SignInRequired(opts.agent, opts.title, methods, command);
}

/** The folder `cmd` runs from, when that is in strut's own: the person's
 *  terminal does not have it. */
function carriedFolder(cmd: string, path: string | undefined, strutDir: string): string | undefined {
  const dir = folderOnPath(cmd, path);
  return dir && (realpathSync(dir) + sep).startsWith(realpathSync(strutDir) + sep) ? dir : undefined;
}

/** A terminal method as one line for a shell: its `env`, the agent's own
 *  command line, its `args`. `carried` goes last on that line's PATH, not in
 *  front of the program: what npx starts looks for `node` on PATH too. */
export function terminalCommand(line: readonly string[], m: Pick<AuthMethod, "args" | "env">, carried?: string): string {
  const env = Object.entries(m.env ?? {})
    .filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string")
    .map(([k, v]) => `${k}=${shellWord(v)}`);
  const path = carried ? [`PATH="$PATH":${shellWord(carried)}`] : [];
  return [...path, ...env, ...[...line, ...(m.args ?? [])].map(shellWord)].join(" ");
}

function shellWord(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
