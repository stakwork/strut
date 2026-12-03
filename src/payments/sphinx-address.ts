/**
 * Strict parsing and validation for Sphinx payout addresses
 * (`<pubkey>_<lsp_pubkey>_<scid>`), shared by visitor sign-in
 * (`src/visitors.ts`) and worker payouts (`src/payments/payouts.ts`).
 *
 * Enforces:
 * - bounded total length (`SPHINX_ADDRESS_MAX_LENGTH`),
 * - compressed 33-byte secp256k1 on-curve points for both `pubkey` and `lsp_pubkey`,
 * - `scid` in uint64 range `1..2^64-1` with no leading zeros,
 * - optional allowlist of trusted LSP pubkeys (`STRUT_TRUSTED_SPHINX_LSPS`).
 */
import { secp256k1 } from "@noble/curves/secp256k1";

/** Maximum accepted Sphinx address length (66 + 1 + 66 + 1 + 20 = 154 chars, with headroom for trim). */
export const SPHINX_ADDRESS_MAX_LENGTH = 160;
/** Maximum valid uint64 short channel id (2^64 - 1). */
export const SPHINX_SCID_MAX = 0xffffffffffffffffn;
/** Env var for optional comma-separated trusted Sphinx LSP compressed pubkeys. */
export const TRUSTED_SPHINX_LSPS_ENV = "STRUT_TRUSTED_SPHINX_LSPS";

const COMPRESSED_PUBKEY_HEX = /^0[23][0-9a-f]{64}$/;
const SPHINX_ADDRESS_SHAPE = /^(0[23][0-9a-f]{64})_(0[23][0-9a-f]{64})_([1-9]\d{0,19})$/;

export interface ParsedSphinxAddress {
  /** Normalized lowercase `<pubkey>_<lsp_pubkey>_<scid>`. */
  address: string;
  /** Compressed 33-byte hex pubkey of the recipient node. */
  pubkey: string;
  /** Compressed 33-byte hex pubkey of the routing LSP. */
  lspPubkey: string;
  /** Decimal uint64 short channel id (`1..2^64-1`). */
  scid: string;
}

/** True when `hex` is a lowercase 33-byte compressed secp256k1 pubkey on the curve. */
export function isCompressedSecp256k1Pubkey(hex: string): boolean {
  if (!COMPRESSED_PUBKEY_HEX.test(hex)) return false;
  try {
    secp256k1.Point.fromHex(hex);
    return true;
  } catch {
    return false;
  }
}

/** Parse and strictly validate a Sphinx address, returning undefined on any failure. */
export function parseSphinxAddress(raw: unknown): ParsedSphinxAddress | undefined {
  if (typeof raw !== "string" || raw.length > SPHINX_ADDRESS_MAX_LENGTH) return undefined;
  const address = raw.trim().toLowerCase();
  const m = SPHINX_ADDRESS_SHAPE.exec(address);
  if (!m) return undefined;
  const [, pubkey, lspPubkey, scid] = m;
  if (!pubkey || !lspPubkey || !scid) return undefined;
  const scidValue = BigInt(scid);
  if (scidValue < 1n || scidValue > SPHINX_SCID_MAX) return undefined;
  if (!isCompressedSecp256k1Pubkey(pubkey) || !isCompressedSecp256k1Pubkey(lspPubkey)) return undefined;
  return { address, pubkey, lspPubkey, scid };
}

/** `STRUT_TRUSTED_SPHINX_LSPS` as a list: unset or blank is undefined (any valid on-curve LSP). */
export function trustedSphinxLspsFromEnv(raw: string | undefined): string[] | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  return s.split(",").map((e) => e.trim()).filter(Boolean);
}

/** Compile a trusted LSP pubkey allowlist. Throws on invalid pubkeys at boot.
 *  Returns undefined when no allowlist is configured (empty or omitted). */
export function trustedSphinxLsps(list: readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (!list || list.length === 0) return undefined;
  const set = new Set<string>();
  for (const raw of list) {
    const key = raw.trim().toLowerCase();
    if (!isCompressedSecp256k1Pubkey(key)) {
      throw new Error(`${TRUSTED_SPHINX_LSPS_ENV}: "${raw.trim()}" is not a valid compressed secp256k1 pubkey`);
    }
    set.add(key);
  }
  return set;
}
