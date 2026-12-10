/**
 * The machine's own git login (src/git-login.ts), and what a secret that
 * serves a git host reads with it on a person's own machine
 * (`hideSecrets`, src/capabilities.ts). What git itself is handed there is
 * in git-credentials.test.ts.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actorSecretStore } from "./actor-secrets.js";
import { gitLocalOf, machineLoginOf, secretsCapability } from "./capabilities.js";
import { gitSecretOf, STRUT_GIT_HOSTS } from "./git-hosts.js";
import { machineLogin } from "./git-login.js";
import { MemorySecretStore } from "./secret-store.js";
import { runProcess, type ProcessRequest, type ProcessResult } from "./shell.js";

describe("the machine's own git login", () => {
  let root: string;
  let runs = 0;
  /** A machine whose git has one helper, which knows git.acme.test alone
   *  (as a keychain or `gh auth setup-git` knows a host), and an askpass
   *  that must never be asked. Never the real machine's config. */
  let machine: (req: ProcessRequest) => Promise<ProcessResult>;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "strut-git-login-"));
    const helper = join(root, "helper.sh");
    await writeFile(
      helper,
      '#!/bin/sh\ntest "$1" = get || exit 0\nh=\nwhile IFS= read -r l; do case "$l" in host=*) h="${l#host=}";; esac; done\ntest "$h" = git.acme.test || exit 0\necho username=me\necho password=acme-login\n',
      { mode: 0o755 },
    );
    const askpass = join(root, "askpass.sh");
    await writeFile(askpass, "#!/bin/sh\necho ASKPASS-SENTINEL\n", { mode: 0o755 });
    const config = join(root, "gitconfig");
    await writeFile(config, `[credential]\n\thelper = !${helper}\n[core]\n\taskPass = ${askpass}\n`);
    machine = (req) => {
      runs++;
      return runProcess({ ...req, env: { GIT_CONFIG_NOSYSTEM: "1", HOME: root, GIT_CONFIG_GLOBAL: config, ...req.env } });
    };
  });
  after(() => rm(root, { recursive: true, force: true }));

  it("is what the machine's helpers hold for the host, and nothing for another: no prompt, no askpass", async () => {
    const login = machineLogin(machine);
    assert.equal(await login("git.acme.test"), "acme-login");
    assert.equal(await login("github.com"), undefined);
  });

  it("is read again only once a minute for a host, one read at a time", async () => {
    let now = 0;
    const login = machineLogin(machine, 60_000, () => now);
    const from = runs;
    assert.deepEqual(await Promise.all([login("git.acme.test"), login("git.acme.test")]), ["acme-login", "acme-login"]);
    now = 59_000;
    assert.equal(await login("git.acme.test"), "acme-login");
    assert.equal(runs - from, 1, "one read");
    now = 61_000;
    await login("git.acme.test");
    assert.equal(runs - from, 2, "and again after a minute");
  });
});

describe("on a person's own machine, a secret that serves a git host reads the machine's login for it", () => {
  const asked: string[] = [];
  const login = async (host: string) => {
    asked.push(host);
    return host === "nowhere.test" ? undefined : `login@${host}`;
  };
  const hosts = gitSecretOf([
    ...STRUT_GIT_HOSTS,
    { host: "git.acme.test", secret: "FORGE_TOKEN" },
    { host: "nowhere.test", secret: "NOWHERE_TOKEN" },
    { host: "a.test", secret: "TWO" },
    { host: "b.test", secret: "TWO" },
  ]);

  it("by its name and by a URL, with a saved value first", async () => {
    const store = new MemorySecretStore();
    await store.set("FORGE_TOKEN", "saved-forge");
    const cap = secretsCapability(store, { gitSecret: hosts, gitLocal: login });
    assert.equal(await cap.get("GITHUB_TOKEN"), "login@github.com", "what strut's github/* steps read, by name");
    assert.equal(await cap.git!("https://github.com/a/b"), "login@github.com");
    assert.equal(await cap.get("FORGE_TOKEN"), "saved-forge", "a saved one wins");
    assert.equal(await cap.git!("https://git.acme.test/a/b"), "saved-forge");
    assert.equal(await cap.get("NOWHERE_TOKEN"), undefined, "a host the machine has no login for");
    assert.equal(await cap.get("TWO"), undefined, "a secret that serves two hosts names no one host");
    assert.equal(await cap.git!("https://b.test/a/b"), "login@b.test", "a URL does");
    asked.length = 0;
    assert.equal(await cap.get("OPENAI_API_KEY"), undefined, "a secret that serves no host");
    assert.equal(await cap.git!("https://evil.example/a/b"), undefined, "a host no secret serves");
    assert.equal(await cap.git!("http://github.com/a/b"), undefined, "plain http to another machine");
    assert.deepEqual(asked, [], "none of them asks the machine");
    assert.equal(machineLoginOf(cap), login);
    assert.ok(gitLocalOf(cap));
  });

  it("bound to a person: their own first, then the machine's", async () => {
    const actors = actorSecretStore(new MemorySecretStore());
    await actors.set("ada", "GITHUB_TOKEN", "ada-gh");
    const cap = secretsCapability(new MemorySecretStore(), { actors, gitSecret: hosts, gitLocal: login });
    assert.equal(await cap.forPrincipal!("ada").get("GITHUB_TOKEN"), "ada-gh");
    assert.equal(await cap.forPrincipal!("bob").get("GITHUB_TOKEN"), "login@github.com");
    assert.equal(machineLoginOf(cap.forPrincipal!("bob")), login);
  });

  it("never on a server", async () => {
    asked.length = 0;
    const cap = secretsCapability(new MemorySecretStore(), { gitSecret: hosts });
    assert.equal(await cap.get("GITHUB_TOKEN"), undefined);
    assert.equal(await cap.git!("https://github.com/a/b"), undefined);
    assert.deepEqual(asked, []);
    assert.equal(machineLoginOf(cap), undefined);
    assert.equal(gitLocalOf(cap), false);
  });
});
