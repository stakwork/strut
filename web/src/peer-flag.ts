// A workflow's top-level `peer:` flag: `true`, `"person"` or absent. The
// server reads `peer: false` as closed too; the editor writes "off" as the
// key removed, so the YAML says nothing it does not mean.
export type PeerValue = true | "person" | undefined;

export type PeerOption = "" | "true" | "person";

export const PEER_OPTIONS: ReadonlyArray<{ value: PeerOption; label: string }> = [
  { value: "", label: "Peers: off" },
  { value: "true", label: "Open to peers" },
  { value: "person", label: "Open to peers (person)" },
];

/** The flag as a parsed YAML object / flow says it; anything else is off. */
export function readPeer(doc: { peer?: unknown } | null | undefined): PeerValue {
  const p = doc?.peer;
  return p === true || p === "person" ? p : undefined;
}

/** Serialize a `PeerValue` for the topbar `<select>`. */
export function peerToOption(value: PeerValue): PeerOption {
  return value === true ? "true" : value === "person" ? "person" : "";
}

/** Parse a `<select>` option value back to a `PeerValue`. */
export function optionToPeer(option: string): PeerValue {
  return option === "true" ? true : option === "person" ? "person" : undefined;
}

/** Tooltip describing the current `peer:` setting. */
export function peerTooltip(value: PeerValue): string {
  if (value === "person") return "Open to peers only via a person's credential (peer: person)";
  if (value === true) return "Other strut servers (peers) can run this workflow through strut/run-workflow (peer: true)";
  return "Closed to other strut servers (peers). Choose Open to peers or Open to peers (person).";
}

/** Apply `value` to a top-level object, removing the key when off. */
export function applyPeer<T extends Record<string, unknown>>(doc: T, value: PeerValue): T {
  const { peer: _drop, ...rest } = doc;
  return (value ? { ...rest, peer: value } : rest) as T;
}
