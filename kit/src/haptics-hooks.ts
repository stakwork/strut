/** `useHaptics` (./haptics): a tap or a buzz the HOST plays on the device —
 *  an app's frame can play none of its own. */
import { useStrutHaptics } from "./provider.js";
import type { HapticKind } from "./haptics/protocol.js";

export interface UseHaptics {
  /** The host plays haptics here (a phone: Peel, or a phone's browser). */
  available: boolean;
  /** Play one (`medium` when none is named): true when the host did. False
   *  where nothing plays one; never throws but for an unknown kind. */
  play(kind?: HapticKind): Promise<boolean>;
}

export function useHaptics(): UseHaptics {
  const haptics = useStrutHaptics();
  return { available: haptics.available(), play: haptics.play };
}
