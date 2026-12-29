// Hover preview for a Concept: lazily fetches the node from the graph when
// hovered and shows its description, a docs excerpt, and quick actions to open
// the full page in the panel or in Knowledge.
import { useState, type ReactNode } from "react";
import { ArrowUpRight, Loader2 } from "lucide-react";
import { useHost } from "@strut/kit";
import { ConceptNodeIcon, SeededConceptIcon, useNode } from "strut/views";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { cn } from "@/lib/utils";
import { conceptLink } from "../lib/jobs";
import { errorText } from "./bits";

export interface HoverableConcept {
  ref_id: string;
  name: string;
  peer?: string;
  seeded?: boolean;
  seededRepo?: string;
}

export function ConceptHoverCard({
  concept,
  onSelect,
  side = "top",
  children,
}: {
  concept: HoverableConcept;
  onSelect?: (refId: string, name: string, peer?: string) => void;
  side?: "top" | "bottom" | "left" | "right";
  children: ReactNode;
}) {
  const host = useHost();
  const [open, setOpen] = useState(false);
  const node = useNode(open && !concept.peer ? concept.ref_id : undefined);

  const props = node.data?.properties;
  const description = typeof props?.["description"] === "string" ? props["description"].trim() : "";
  const docs = typeof props?.["docs"] === "string" ? props["docs"].trim() : "";

  return (
    <HoverCard open={open} onOpenChange={setOpen} openDelay={200} closeDelay={150}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent
        side={side}
        align="start"
        sideOffset={6}
        className="w-80 p-3 text-left"
        data-testid="concept-hover-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-col gap-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <ConceptNodeIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-xs font-medium text-foreground">{concept.name}</span>
              <SeededConceptIcon
                seeded={concept.seeded ?? node.data?.seeded}
                repository={concept.seededRepo ?? node.data?.seededRepo}
                size={12}
              />
            </div>
            {concept.peer && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                @{concept.peer}
              </span>
            )}
          </div>

          {concept.peer ? (
            <p className="text-xs leading-relaxed text-muted-foreground">
              This Concept lives in @{concept.peer}&apos;s graph and cannot be previewed here.
            </p>
          ) : node.isPending ? (
            <div className="flex items-center gap-1.5 py-1 text-xs text-muted-foreground">
              <Loader2 className="size-3 animate-spin" />
              Loading…
            </div>
          ) : node.isError ? (
            <p className="text-xs text-muted-foreground">{errorText(node.error)}</p>
          ) : description || docs ? (
            <div className="flex flex-col gap-1.5">
              {description && <p className="line-clamp-3 text-xs leading-relaxed text-foreground/90">{description}</p>}
              {docs && (
                <p
                  className={cn(
                    "whitespace-pre-line text-xs leading-relaxed text-muted-foreground",
                    description ? "line-clamp-3 border-t pt-1.5" : "line-clamp-5",
                  )}
                >
                  {docs}
                </p>
              )}
            </div>
          ) : (
            <p className="text-xs italic text-muted-foreground">No description stored on this Concept.</p>
          )}

          {(onSelect || !concept.peer) && (
            <div className="flex items-center justify-between gap-2 border-t pt-2 text-[11px] text-muted-foreground">
              {onSelect ? (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    onSelect(concept.ref_id, concept.name, concept.peer);
                  }}
                  className="cursor-pointer transition-colors hover:text-foreground"
                >
                  Read full Concept
                </button>
              ) : (
                <span />
              )}
              {!concept.peer && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    void host.openLink(conceptLink(concept.ref_id, { open: "tab" }));
                  }}
                  className="inline-flex cursor-pointer items-center gap-0.5 transition-colors hover:text-foreground"
                >
                  Open in Knowledge
                  <ArrowUpRight aria-hidden className="size-3" />
                </button>
              )}
            </div>
          )}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
