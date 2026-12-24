// Collapsible docked Jamie panel (`import { JamieDock } from "strut/jamie"`).
// Thin ergonomic wrapper over `JamieEmbed` defaulting to `layout="right-drawer"`
// (or `layout="left-sidebar"` when `side="left"`), for DevOps, Cybersecurity,
// and Infinite Canvas.
import { JamieEmbed, type JamieEmbedProps } from "./JamieEmbed";

export interface JamieDockProps extends JamieEmbedProps {
  /** Convenience shorthand: `"left"` selects `layout="left-sidebar"`, `"right"` (default) selects `layout="right-drawer"`. */
  side?: "left" | "right";
  /** Convenience shorthand: `false` sets `trigger="none"`. */
  showTrigger?: boolean;
}

export function JamieDock({
  side = "right",
  layout,
  showTrigger,
  trigger,
  defaultOpen = true,
  ...rest
}: JamieDockProps) {
  const resolvedLayout = layout ?? (side === "left" ? "left-sidebar" : "right-drawer");
  const resolvedTrigger = trigger ?? (showTrigger === false ? "none" : undefined);
  return (
    <JamieEmbed
      {...rest}
      layout={resolvedLayout}
      {...(resolvedTrigger !== undefined ? { trigger: resolvedTrigger } : {})}
      defaultOpen={defaultOpen}
    />
  );
}
