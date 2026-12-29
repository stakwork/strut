// What an app may draw itself inside its Jamie (`JamieEmbed`): a kind of code
// block (a command with a Run button) or link (one that opens a card of its
// own). Null from either draws it as Jamie does.
import { createContext, useContext, type ReactNode } from "react";
import type { ProposalBrief } from "../lib/types";

export interface JamieSlots {
  renderCodeBlock?: (block: { language: string; code: string }) => ReactNode;
  renderLink?: (link: { href: string; children: ReactNode; defaultOpen: () => void }) => ReactNode;
  /** A proposal's Details were opened or closed. */
  onProposalExpand?: (proposal: ProposalBrief, expanded: boolean) => void;
}

export const JamieSlotsContext = createContext<JamieSlots>({});

export const useJamieSlots = () => useContext(JamieSlotsContext);
