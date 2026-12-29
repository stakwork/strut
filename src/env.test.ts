import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { bootEnv, hiddenFromSteps, KEEP_ENV, scrubProcessEnv, STEP_READABLE_STRUT } from "./env.js";
import { minimalEnv } from "./shell.js";
import { secretsCapability } from "./capabilities.js";
import { MemorySecretStore } from "./secret-store.js";
import { VAULT_KEY_SECRET } from "./privacy/keys.js";

const SRC = dirname(fileURLToPath(import.meta.url));

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith(".ts")) out.push(p);
  }
  return out;
}

/** Every source file under src/ that is not a test or a test helper. */
const sources = () => walk(SRC).filter((p) => !/\.test\.ts$/.test(p) && !/test-util/.test(p));

describe("the env boundary (src/env.ts)", () => {
  // The test runner gives every file its own process, so scrubbing here
  // touches nothing else. Order matters within this file: the read-only
  // cases first, the scrub last.
  it("strut's own code reads the env through bootEnv(), never process.env", () => {
    // A read (`process.env.X`, `process.env["X"]`), or the object handed on
    // whole (`...process.env`, `env: process.env`, `?? process.env`) — what a
    // spawn with the server's env looks like. The builder's prompt text names
    // it in prose; that file is read, never a source of env.
    const read = /process\.env\s*(\[|\.[A-Za-z_])/;
    const handedOn = /\.\.\.process\.env\b|[=?(,:]\s*process\.env\b/;
    const proseOnly = new Set(["ai/prompts.ts"]);
    const offenders = sources()
      // aieo/env.ts is aieo's one door to the environment: `process.env` until
      // a host calls its `useEnv`, as the npm package's users (Hive, staklink)
      // never do. Every other aieo read goes through it.
      .filter((p) => !["env.ts", "aieo/env.ts"].includes(relative(SRC, p)))
      .flatMap((p) =>
        readFileSync(p, "utf8")
          .split("\n")
          .map((line, i) => ({ line, i }))
          .filter(({ line }) => !/^\s*(\*|\/\/|\/\*)/.test(line))
          .filter(({ line }) => read.test(line) || (!proseOnly.has(relative(SRC, p)) && handedOn.test(line)))
          .map(({ i }) => `${relative(SRC, p)}:${i + 1}`),
      );
    assert.deepEqual(offenders, [], "a process.env read or hand-off outside env.ts: use bootEnv() / minimalEnv() (see src/env.ts)");
  });

  it("only shell.ts and the STT model unpack spawn a child directly", () => {
    // shell.ts's `startLocal` is the one door a run's programs go through
    // (`StartProgram`): the ACP client too speaks to a program it is handed.
    const allowed = new Set(["shell.ts", "audio/download.ts"]);
    const offenders = sources()
      .filter((p) => /\b(?:from|import|require)\s*\(?\s*["'](?:node:)?child_process["']/.test(readFileSync(p, "utf8")))
      .map((p) => relative(SRC, p))
      .filter((p) => !allowed.has(p));
    assert.deepEqual(offenders, [], "a child_process import outside shell.ts: spawn through runProcess / ctx.services.shell, whose env is scrubbed");
  });

  it("a step reads none of the server's credentials: every STRUT_ name but strut's step settings, the graph's password and the browser's path answer nothing", async () => {
    const hidden = [
      "STRUT_API_KEY", "strut_api_key", "STRUT_PEER_KEY", "STRUT_HOST_KEYS", "STRUT_PEERS", "STRUT_VOICE_TOKEN",
      "STRUT_MOTHERSHIP_GRANTS_TOKEN", "STRUT_MOTHERSHIP_PROVIDERS_TOKEN", "STRUT_SECRET_KEY", "STRUT_ARCHIVE_S3_SECRET_ACCESS_KEY", "STRUT_RUN_RETENTION",
      "STRUT_NOT_YET_INVENTED", "NEO4J_PASSWORD", "BROWSER_WS_PATH", "L402_ROOT", "CONNECT_TOKEN", "LIGHTNING_DAEMON_TOKEN",
    ];
    const readable = [...STEP_READABLE_STRUT, "NEO4J_URI", "NEO4J_USER", "GITHUB_TOKEN", "ANTHROPIC_API_KEY", "PODS_TOKEN"];
    const env = Object.fromEntries([...hidden, ...readable].map((n) => [n, `env-${n}`]));
    const store = new MemorySecretStore();
    for (const name of readable) await store.set(name, `store-${name}`);
    for (const secrets of [secretsCapability(env), secretsCapability(store, { envFallback: env })]) {
      for (const name of hidden) {
        assert.equal(hiddenFromSteps(name), true, name);
        assert.equal(await secrets.get(name), undefined, name);
      }
      for (const name of readable) {
        assert.equal(hiddenFromSteps(name), false, name);
        assert.ok(await secrets.get(name), name);
      }
    }
  });

  it("STEP_READABLE_STRUT is exactly the STRUT_ names strut's own code reads through a step's secrets", () => {
    // A literal read (`secrets.get("STRUT_X")`, llm.ts `deploymentSetting`),
    // and the privacy vault's key, read through a constant. A new STRUT_
    // setting a step reads is listed there, and a listed one nothing reads
    // any more leaves it.
    const reads = /(?:secrets\??\.get\??\.?\(|deploymentSetting\()\s*"(STRUT_[A-Z0-9_]+)"/g;
    const found = new Set([VAULT_KEY_SECRET]);
    for (const p of sources()) for (const m of readFileSync(p, "utf8").matchAll(reads)) found.add(m[1]!);
    assert.deepEqual([...found].sort(), [...STEP_READABLE_STRUT].sort());
  });

  it("before the scrub, bootEnv() IS process.env", () => {
    assert.equal(bootEnv(), process.env);
    process.env["STRUT_ENV_TEST_LIVE"] = "1";
    assert.equal(bootEnv()["STRUT_ENV_TEST_LIVE"], "1");
    delete process.env["STRUT_ENV_TEST_LIVE"];
  });

  it("the scrub keeps the shell's allowlist, drops the rest from process.env, and keeps every value in the boot snapshot", () => {
    process.env["STRUT_SECRET_KEY"] = "sk-deployment";
    process.env["ANTHROPIC_API_KEY"] = "sk-ant";
    process.env["STRUT_PORT"] = "3999";
    process.env["KEPT_BY_REQUEST"] = "yes";
    process.env["STRUT_ENV_KEEP"] = "KEPT_BY_REQUEST, ALSO_KEPT";
    process.env["ALSO_KEPT"] = "yes";
    const path = process.env["PATH"];

    const gone = scrubProcessEnv();

    for (const k of ["STRUT_SECRET_KEY", "ANTHROPIC_API_KEY", "STRUT_PORT", "STRUT_ENV_KEEP"]) {
      assert.equal(process.env[k], undefined, `${k} should be gone from process.env`);
      assert.ok(gone.includes(k), `${k} should be reported`);
    }
    assert.equal(process.env["PATH"], path, "PATH stays");
    assert.equal(process.env["KEPT_BY_REQUEST"], "yes", "STRUT_ENV_KEEP keeps a named variable");
    assert.equal(process.env["ALSO_KEPT"], "yes");
    assert.deepEqual(gone, [...gone].sort());
    for (const k of KEEP_ENV) assert.ok(!gone.includes(k), `${k} is on the keep list`);

    const boot = bootEnv();
    assert.notEqual(boot, process.env, "the snapshot is a copy now");
    assert.equal(boot["STRUT_SECRET_KEY"], "sk-deployment");
    assert.equal(boot["ANTHROPIC_API_KEY"], "sk-ant");
    assert.equal(boot["STRUT_PORT"], "3999");
    assert.equal(boot["PATH"], path);

    // The child env is built from the snapshot: the same allowlist, nothing more.
    const child = minimalEnv();
    assert.equal(child["PATH"], path);
    assert.equal(child["STRUT_SECRET_KEY"], undefined);
    assert.equal(child["KEPT_BY_REQUEST"], undefined, "STRUT_ENV_KEEP widens the server's env, never a child's");

    // Idempotent: the second call changes nothing and answers the same list.
    process.env["LATE"] = "1";
    assert.deepEqual(scrubProcessEnv(), gone);
    assert.equal(process.env["LATE"], "1");
    delete process.env["LATE"];
  });
});
