import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyPeer, optionToPeer, PEER_OPTIONS, peerToOption, peerTooltip, readPeer } from "./peer-flag";

describe("peer flag", () => {
  it("reads true and person, everything else is off", () => {
    assert.equal(readPeer({ peer: true }), true);
    assert.equal(readPeer({ peer: "person" }), "person");
    assert.equal(readPeer({ peer: false }), undefined);
    assert.equal(readPeer({}), undefined);
    assert.equal(readPeer(null), undefined);
  });
  it("maps between PeerValue and select options", () => {
    assert.equal(peerToOption(undefined), "");
    assert.equal(peerToOption(true), "true");
    assert.equal(peerToOption("person"), "person");
    assert.equal(optionToPeer(""), undefined);
    assert.equal(optionToPeer("true"), true);
    assert.equal(optionToPeer("person"), "person");
    assert.equal(optionToPeer("other"), undefined);
    assert.deepEqual(PEER_OPTIONS.map((o) => o.value), ["", "true", "person"]);
  });
  it("applies by setting or removing the key, keeping the rest", () => {
    assert.deepEqual(applyPeer({ name: "a", steps: [] }, true), { name: "a", steps: [], peer: true });
    assert.deepEqual(applyPeer({ name: "a", steps: [] }, "person"), { name: "a", steps: [], peer: "person" });
    assert.deepEqual(applyPeer({ name: "a", peer: true, sealed: true }, undefined), { name: "a", sealed: true });
    assert.deepEqual(applyPeer({ name: "a", peer: true }, "person"), { name: "a", peer: "person" });
    assert.deepEqual(applyPeer({ peer: "person" }, "person"), { peer: "person" });
  });
  it("describes each mode in its tooltip", () => {
    assert.match(peerTooltip("person"), /peer: person/);
    assert.match(peerTooltip(true), /peer: true/);
    assert.match(peerTooltip(undefined), /Closed/);
  });
});
