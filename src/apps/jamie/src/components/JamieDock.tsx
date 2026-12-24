// Collapsible docked Jamie panel (`import { JamieDock } from "strut/jamie"`).
// Wraps `JamieEmbed` with open/closed state, an optional compact trigger button
// when closed, and header controls (new chat + close).
import { useCallback, useState } from "react";
import { MessageCircle, Plus, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { IconButton } from "./bits";
import { JamieEmbed, type JamieEmbedProps } from "./JamieEmbed";
import { useOptionalJamieEmbed } from "./JamieProvider";

export interface JamieDockProps extends JamieEmbedProps {
  /** Controlled open state (overrides `JamieProvider.open` if passed). */
  open?: boolean;
  /** Initial open state when uncontrolled and outside `JamieProvider` (default `true`). */
  defaultOpen?: boolean;
  /** Fired whenever open state changes. */
  onOpenChange?: (open: boolean) => void;
  /** Optional close callback fired when the header close button is clicked. */
  onClose?: () => void;
  /** Which side the dock sits on (controls border edge; default `"right"`). */
  side?: "left" | "right";
  /** Panel width when open (CSS length or pixels; default `"400px"`). */
  width?: number | string;
  /** Render a compact reopen button when closed (default `true`). */
  showTrigger?: boolean;
  /** Label on the compact reopen trigger button (default `"Ask Jamie"`). */
  triggerLabel?: string;
}

export function JamieDock({
  open: propOpen,
  defaultOpen = true,
  onOpenChange,
  onClose,
  side = "right",
  width = 400,
  showTrigger = true,
  triggerLabel = "Ask Jamie",
  headerActions,
  className,
  ...embedProps
}: JamieDockProps) {
  const provider = useOptionalJamieEmbed();
  const [localOpen, setLocalOpen] = useState(defaultOpen);

  const open = propOpen !== undefined ? propOpen : provider ? provider.open : localOpen;

  const setOpen = useCallback(
    (next: boolean) => {
      if (propOpen === undefined) {
        if (provider) provider.setOpen(next);
        else setLocalOpen(next);
      }
      onOpenChange?.(next);
    },
    [propOpen, provider, onOpenChange],
  );

  const handleClose = useCallback(() => {
    setOpen(false);
    onClose?.();
  }, [setOpen, onClose]);

  if (!open) {
    if (!showTrigger) return null;
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        data-testid="jamie-dock-trigger"
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full border bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-muted",
          className,
        )}
      >
        <MessageCircle className="size-3.5" />
        <span>{triggerLabel}</span>
      </button>
    );
  }

  const widthStyle = typeof width === "number" ? `${width}px` : width;

  return (
    <aside
      style={{ width: widthStyle }}
      data-testid="jamie-dock"
      data-side={side}
      className={cn(
        "flex h-full min-h-0 shrink-0 flex-col overflow-hidden bg-background text-foreground",
        side === "left" ? "border-r" : "border-l",
        className,
      )}
    >
      <JamieEmbed
        {...embedProps}
        headerActions={
          <>
            {headerActions}
            {provider && embedProps.session === undefined && (
              <IconButton label="New chat" onClick={() => provider.startNewSession()}>
                <Plus />
              </IconButton>
            )}
            <IconButton label="Close Jamie" onClick={handleClose}>
              <X />
            </IconButton>
          </>
        }
      />
    </aside>
  );
}
