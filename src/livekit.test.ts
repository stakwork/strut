import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { DEFAULT_LIVEKIT_URL, livekitConfig, mintLiveKitToken } from "./livekit.js";
import livekitTokenStep from "./steps/lib/livekit/token.js";

describe("livekit helpers & livekit/token step", () => {
  it("defaults LIVEKIT_URL to wss://livekit.sphinx.chat and respects overrides", () => {
    const def = livekitConfig({});
    assert.equal(def.url, DEFAULT_LIVEKIT_URL);
    assert.equal(def.url, "wss://livekit.sphinx.chat");

    const local = livekitConfig({
      LIVEKIT_URL: "ws://127.0.0.1:7880",
      LIVEKIT_API_KEY: "devkey",
      LIVEKIT_API_SECRET: "secret",
    });
    assert.deepEqual(local, { url: "ws://127.0.0.1:7880", apiKey: "devkey", apiSecret: "secret" });
  });

  it("mints a valid HS256 LiveKit subscribe-only JWT by default", () => {
    const { token, expiresAt } = mintLiveKitToken({
      apiKey: "devkey",
      apiSecret: "secret",
      room: "mower-inc-1",
      identity: "worker-alice",
      ttlSec: 300,
      nowSec: 1_700_000_000,
    });
    assert.equal(expiresAt, 1_700_000_300_000);
    const parts = token.split(".");
    assert.equal(parts.length, 3);
    const expectedSig = createHmac("sha256", "secret").update(`${parts[0]}.${parts[1]}`).digest("base64url");
    assert.equal(parts[2], expectedSig);

    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    assert.deepEqual(header, { alg: "HS256", typ: "JWT" });
    assert.equal(payload.iss, "devkey");
    assert.equal(payload.sub, "worker-alice");
    assert.equal(payload.nbf, 1_700_000_000);
    assert.equal(payload.exp, 1_700_000_300);
    assert.deepEqual(payload.video, {
      roomJoin: true,
      room: "mower-inc-1",
      canSubscribe: true,
      canPublish: false,
      canPublishData: false,
    });
  });

  it("livekit/token step reads secrets and mints subscribe-only token", async () => {
    const secrets = new Map<string, string>([
      ["LIVEKIT_URL", "ws://127.0.0.1:7880"],
      ["LIVEKIT_API_KEY", "devkey"],
      ["LIVEKIT_API_SECRET", "secret"],
    ]);
    const res = (await livekitTokenStep.run(
      { room: "mower-room-1", identity: "viewer-1", canSubscribe: true, canPublish: false, canPublishData: false, ttlSec: 120 },
      { services: { secrets: { get: async (k: string) => secrets.get(k) } } } as any,
    )) as { url: string; room: string; identity: string; token: string; expiresAt: number };

    assert.equal(res.url, "ws://127.0.0.1:7880");
    assert.equal(res.room, "mower-room-1");
    assert.equal(res.identity, "viewer-1");
    assert.equal(res.token.split(".").length, 3);
    assert.ok(res.expiresAt > Date.now());
  });
});
