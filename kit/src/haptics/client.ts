/** The app's side of the host's haptics (./protocol): `available` when the
 *  host offers `experimental["strut/haptics"]`; `play` asks it to play one
 *  and answers whether it did. No React. */
import { DEFAULT_HAPTIC, HAPTICS_PASS_THROUGH, HAPTICS_PLAY_METHOD, HAPTICS_PLAY_TIMEOUT_MS, HAPTIC_KINDS, hapticsCapabilityOf, isHapticKind, type HapticKind } from "./protocol.js";

/** What of the MCP Apps `App` the client uses. */
export interface HapticsBridgeApp {
  getHostCapabilities(): unknown;
  request(r: { method: string; params?: Record<string, unknown> }, schema: unknown, options?: { timeout?: number }): Promise<unknown>;
}

export interface HapticsClient {
  available(): boolean;
  /** Play one: true when the host did. False where the host plays none, or
   *  dropped it (too soon after the last). Never rejects but for a kind it
   *  does not know. */
  play(kind?: HapticKind): Promise<boolean>;
}

const unknownKind = (kind: unknown) => new Error(`haptics: "${String(kind)}" is not a kind — one of ${HAPTIC_KINDS.join(", ")}`);

export function createBridgeHaptics(app: HapticsBridgeApp): HapticsClient {
  const available = () => hapticsCapabilityOf(app.getHostCapabilities());
  return {
    available,
    async play(kind = DEFAULT_HAPTIC) {
      if (!isHapticKind(kind)) throw unknownKind(kind);
      if (!available()) return false;
      try {
        const r = (await app.request({ method: HAPTICS_PLAY_METHOD, params: { kind } }, HAPTICS_PASS_THROUGH, { timeout: HAPTICS_PLAY_TIMEOUT_MS })) as { played?: unknown } | undefined;
        return r?.played === true;
      } catch {
        return false;
      }
    },
  };
}

export const NO_HAPTICS: HapticsClient = {
  available: () => false,
  play: async (kind = DEFAULT_HAPTIC) => {
    if (!isHapticKind(kind)) throw unknownKind(kind);
    return false;
  },
};
