import type { StepContext } from "../../../core.js";
import type { StrutCapabilities } from "../../../capabilities.js";
import type { InboxCapability } from "../../../inbox.js";

export function messageDoor(type: string, ctx?: StepContext<StrutCapabilities>): { inbox: InboxCapability; actor: string } {
  const inbox = ctx?.services?.inbox;
  if (!inbox) {
    throw new Error(`${type} requires strut's inbox service (ctx.services.inbox); the standard strut server provides it.`);
  }
  const actor = ctx?.actor?.trim();
  if (!actor) {
    throw new Error(`${type}: no recipient actor — run as an actor`);
  }
  return { inbox, actor };
}
