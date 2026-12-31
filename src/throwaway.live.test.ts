/**
 * LIVE: a throwaway strut's homes in container mode, on the Docker this
 * machine runs. Skipped unless STRUT_TEST_DOCKER=1 (`npm run test:docker`).
 * It uses strut's image when one is local (ghcr.io/stakwork/strut:*),
 * otherwise node:22-bookworm-slim. Everything it makes goes with the
 * throwaways it opens.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { docker } from "./agent-launcher/docker.js";
import { HOMES_LABEL, homeVolume } from "./agent-launcher/shape.js";

const live = process.env["STRUT_TEST_DOCKER"] === "1";
const host = process.env["DOCKER_HOST"];
const api = docker(host?.startsWith("unix://") ? host.slice("unix://".length) : "/var/run/docker.sock");

async function pickImage(): Promise<string> {
  const images = await api.call<{ RepoTags: string[] | null }[]>("GET", "/images/json");
  const tags = images.flatMap((i) => i.RepoTags ?? []);
  const strut = tags.find((t) => t === "ghcr.io/stakwork/strut:stable") ?? tags.find((t) => t.startsWith("ghcr.io/stakwork/strut:"));
  if (strut) return strut;
  const fallback = "node:22-bookworm-slim";
  if (!tags.includes(fallback)) await api.call("POST", "/images/create?fromImage=node&tag=22-bookworm-slim");
  return fallback;
}

/** The homes labelled as a strut's own (`LauncherSettings.homes`). */
async function homesOf(dataDir: string): Promise<string[]> {
  const labelled = encodeURIComponent(JSON.stringify({ label: [`${HOMES_LABEL}=${dataDir}`] }));
  const { Volumes } = await api.call<{ Volumes: { Name: string }[] | null }>("GET", `/volumes?filters=${labelled}`);
  return (Volumes ?? []).map((v) => v.Name);
}

describe("a throwaway strut's homes (STRUT_TEST_DOCKER=1)", { skip: live ? false : "STRUT_TEST_DOCKER not set" }, () => {
  const saved = { launcher: process.env["STRUT_AGENT_LAUNCHER"], image: process.env["STRUT_SANDBOX_IMAGE"] };
  before(async () => {
    process.env["STRUT_AGENT_LAUNCHER"] = "docker";
    process.env["STRUT_SANDBOX_IMAGE"] = await pickImage();
  });
  after(() => {
    for (const [k, v] of [["STRUT_AGENT_LAUNCHER", saved.launcher], ["STRUT_SANDBOX_IMAGE", saved.image]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("two fresh samples acting as the same person each have a home of their own, kept across the sample's runs, and none is left once it ends", async () => {
    const { openThrowaway } = await import("./throwaway.js");
    const { createRegistry } = await import("./steps/registry.js");
    const registry = await createRegistry([]);
    // What the home holds, then a mark of this sample's left in it.
    const yaml = ["name: home", "steps:", "  - id: x", "    type: exec", "    config:", "      cmd: sh", "      args:", "        - -c", '        - "ls -A $HOME | grep left-by | tr \'\\\\n\' \' \'; touch $HOME/left-by-{{ input.who }}"', ""].join("\n");
    const sample = () => openThrowaway({ registry, admin: "pat", label: "home test" }, { workflows: [{ name: "home", yaml }] });
    const seen = async (t: Awaited<ReturnType<typeof sample>>, who: string) => ((await t.run("home", { who })) as { stdout: string }).stdout.trim();
    const a = await sample();
    const b = await sample();
    try {
      assert.equal(await seen(a, "a"), "", "a sample's home starts empty");
      assert.equal(await seen(a, "a2"), "left-by-a", "and keeps what its own runs left");
      assert.equal(await seen(b, "b"), "", "another sample acting as the same person sees nothing of it");
      assert.equal(await seen(a, "a3"), "left-by-a left-by-a2", "nor does it see the other's");
      const [homeA, homeB] = [await homesOf(a.dataDir), await homesOf(b.dataDir)];
      assert.deepEqual([homeA, homeB], [[homeVolume("pat", a.dataDir)], [homeVolume("pat", b.dataDir)]], "one home each, never the person's own on this host");
      assert.notEqual(homeA[0], homeVolume("pat"));
    } finally {
      await a.close();
      await b.close();
    }
    assert.deepEqual([await homesOf(a.dataDir), await homesOf(b.dataDir)], [[], []], "none is left once a sample ends");
  });
});
