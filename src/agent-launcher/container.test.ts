/** The launcher container's settings and a sandbox's network walls, offline. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { containerSettings } from "./container.js";
import { sandboxCreate } from "./shape.js";
import { wallRules } from "./walls.js";

const env = { STRUT_AGENT_LAUNCHER: "/run/strut-launcher/launcher.sock", STRUT_SANDBOX_STRUT_URL: "http://strut:3000", STRUT_WORKSPACE: "/data/workspace" };
const volume = { Type: "volume", Name: "stadeum_strut-workspace", Source: "/var/lib/docker/volumes/x/_data", Destination: "/data/workspace" };
const socket = { Type: "bind", Source: "/var/run/docker.sock", Destination: "/var/run/docker.sock" };
const self = (...Mounts: Array<Record<string, string>>) => async () => ({ Image: "sha256:abc", Mounts: Mounts as never });

describe("the launcher container's settings", () => {
  it("its own image for every sandbox, strut's volume from its own mount, strut's address from the setting", async () => {
    const { path, settings: s } = await containerSettings(env, self(socket, volume));
    assert.equal(path, "/run/strut-launcher/launcher.sock");
    assert.deepEqual([s.image, s.network, s.strut, s.dataDir, s.stepsDir, s.dataVolume], ["sha256:abc", "strut-agents", { host: "strut", port: 3000 }, "/data/workspace", "/data/workspace/steps", { name: "stadeum_strut-workspace", at: "/data/workspace" }]);
    const mounts = (sandboxCreate({ run: "r" }, s).body["HostConfig"] as { Mounts: Array<Record<string, unknown>> }).Mounts;
    assert.deepEqual(mounts[0], { Type: "volume", Source: "stadeum_strut-workspace", Target: "/data/workspace/artifacts/r", VolumeOptions: { Subpath: "artifacts/r", NoCopy: true } });
  });

  it("the deepest mount that holds the data folder, another image or network when named, a folder at the same path on the host", async () => {
    const outer = { ...volume, Name: "outer", Destination: "/data" };
    assert.equal((await containerSettings(env, self(outer, volume))).settings.dataVolume?.name, "stadeum_strut-workspace");
    const named = (await containerSettings({ ...env, STRUT_SANDBOX_IMAGE: "strut:mine", STRUT_SANDBOX_NETWORK: "mine" }, self(volume))).settings;
    assert.deepEqual([named.image, named.network, named.agentsVolume], ["strut:mine", "mine", "mine"]);
    assert.equal((await containerSettings(env, self({ Type: "bind", Source: "/data/workspace", Destination: "/data/workspace" }))).settings.dataVolume, undefined);
  });

  it("stops, saying why, without a socket's path, strut's address, or strut's data", async () => {
    await assert.rejects(containerSettings({ ...env, STRUT_AGENT_LAUNCHER: "docker" }, self(volume)), /must be the path of the socket/);
    await assert.rejects(containerSettings({ ...env, STRUT_SANDBOX_STRUT_URL: "" }, self(volume)), /STRUT_SANDBOX_STRUT_URL is where a sandbox reaches strut/);
    await assert.rejects(containerSettings(env, self(socket)), /data folder \/data\/workspace is not on a volume of this container/);
    await assert.rejects(containerSettings(env, self({ Type: "bind", Source: "/srv/strut", Destination: "/data/workspace" })), /mounts strut's folders at one path/);
  });
});

describe("a sandbox's network walls", () => {
  it("strut's port before its own network is closed, and a name server before the private ranges are", () => {
    const rules = wallRules({ host: "strut", port: 3000 }, { address: "172.20.0.4", prefix: 16 }).split("\n").map((l) => l.trim());
    const order = ['oifname "lo" accept', "ip daddr strut tcp dport 3000 accept", "ip daddr 172.20.0.4/16 reject", "ip6 daddr", "meta l4proto { tcp, udp } th dport 53 accept", "ip daddr { 0.0.0.0/8,"].map((r) => rules.findIndex((l) => l.startsWith(r)));
    assert.ok(order.every((at, i) => at > (order[i - 1] ?? 0)), JSON.stringify(rules));
    assert.match(rules[order[5]!]!, /169\.254\.0\.0\/16/);
  });
  it("takes no name that is more than a name", () => {
    assert.throws(() => wallRules({ host: "strut accept; }", port: 3000 }, { address: "172.20.0.4", prefix: 16 }), /is not strut's address/);
  });
});
