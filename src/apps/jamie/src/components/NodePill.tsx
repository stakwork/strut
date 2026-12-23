// A pill for a node a chat or a job is linked to (`about` on conversation/get
// and job/get): its type and name, its status when it has one; a tap opens it
// in the app that shows it.
import { ArrowUpRight } from "lucide-react";
import { useHost } from "@strut/kit";
import { cn } from "@/lib/utils";
import { nodeLabel } from "../lib/about";
import type { AboutView } from "../lib/types";

export function NodePill({ node, className }: { node: AboutView; className?: string }) {
  const host = useHost();
  const label = nodeLabel(node);
  return (
    <button
      type="button"
      onClick={() => void host.openLink(node.open)}
      title={[label, node.status, node.why].filter(Boolean).join(" · ")}
      data-testid="node-pill"
      data-node={node.node}
      className={cn(
        "inline-flex max-w-[200px] shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-border bg-muted/60 px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
    >
      <span className="truncate">{label}</span>
      {node.status && <span className="shrink-0 text-muted-foreground">{node.status}</span>}
      <ArrowUpRight className="size-3 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}

