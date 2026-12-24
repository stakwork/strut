// Optional render slots and card callbacks for embedded Jamie instances:
// - `renderCodeBlock`: custom rendering for fenced code blocks (e.g. DevOps `ssm-command`)
// - `renderLink`: custom link rendering (e.g. Infinite Canvas `CanvasRef` links)
// - `onProposalExpand`: fires when a ProposalCard's details are expanded/collapsed
import { createContext, useContext, type ReactNode } from "react";
import type { ProposalBrief } from "../lib/types";

export interface JamieCodeBlockContext {
  language: string;
  code: string;
}

export interface JamieLinkContext {
  href: string;
  children: ReactNode;
  defaultOpen: () => void;
}

export interface JamieRenderSlots {
  renderCodeBlock?: (ctx: JamieCodeBlockContext) => ReactNode | null | undefined;
  renderLink?: (ctx: JamieLinkContext) => ReactNode | null | undefined;
  onProposalExpand?: (proposal: ProposalBrief, expanded: boolean) => void;
}

export const JamieSlotsContext = createContext<JamieRenderSlots>({});

export const useJamieSlots = () => useContext(JamieSlotsContext);
