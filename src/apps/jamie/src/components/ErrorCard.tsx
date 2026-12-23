// A user-friendly error card for temporary model/gateway/network failures and
// raw API error dumps (`friendlyError` from `@strut/kit/folds`): plain-language
// title and guidance, a Temporary pill and Try again button for retryable
// failures on the newest turn, and the original raw error tucked behind an
// expandable Technical details toggle with Copy.
import { useState } from "react";
import { ChevronRight, Clock, CloudOff, Loader2, Pencil, RotateCw, TriangleAlert } from "lucide-react";
import type { FriendlyError } from "@strut/kit/folds";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { CopyButton, Pill } from "./bits";

export function ErrorCard({
  error,
  compact = false,
  onRetry,
  onEdit,
}: {
  error: FriendlyError;
  /** Inside another card (e.g. JobCard): omit the outer border and card padding. */
  compact?: boolean;
  onRetry?: () => Promise<unknown>;
  onEdit?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const Icon = error.kind === "rate_limit" || error.kind === "timeout" ? Clock : error.kind === "api" ? TriangleAlert : CloudOff;
  const serverError = typeof error.statusCode === "number" && error.statusCode >= 500;
  const metaParts: string[] = [];
  if (error.attempts) metaParts.push(`Tried ${error.attempts} times`);
  if (error.statusCode) metaParts.push(`HTTP ${error.statusCode}`);
  const meta = metaParts.join(" · ");

  return (
    <div
      className={cn(
        compact
          ? "text-card-foreground"
          : "rounded-lg border bg-card p-3 text-card-foreground",
        !compact && (serverError ? "border-rose-500/30" : "border-amber-500/30"),
      )}
      data-testid="error-card"
      data-error-kind={error.kind}
    >
      <div className="flex items-center gap-2">
        <Icon
          className={cn(
            "shrink-0",
            compact ? "size-3.5" : "size-4",
            serverError ? "text-rose-600 dark:text-rose-400" : "text-amber-600 dark:text-amber-400",
          )}
        />
        <span className={cn("min-w-0 flex-1 truncate font-medium", compact ? "text-xs" : "text-sm")}>{error.title}</span>
        {error.retryable && <Pill tone="attention">Temporary</Pill>}
      </div>
      <p className={cn("mt-1 text-muted-foreground", compact ? "text-xs" : "text-sm")}>{error.message}</p>
      {meta && <p className="mt-1 text-[11px] text-muted-foreground/80">{meta}</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {onRetry ? (
          <Button
            size="sm"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void onRetry().finally(() => setBusy(false));
            }}
          >
            {busy ? <Loader2 className="animate-spin" /> : <RotateCw />}
            Try again
          </Button>
        ) : onEdit ? (
          <Button size="sm" variant="outline" onClick={onEdit}>
            <Pencil />
            Edit
          </Button>
        ) : null}
        <button
          type="button"
          onClick={() => setShowDetails((v) => !v)}
          aria-expanded={showDetails}
          data-testid="error-details-toggle"
          className="inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRight className={cn("size-3 transition-transform", showDetails && "rotate-90")} />
          <span>Technical details</span>
        </button>
      </div>
      {showDetails && (
        <div className="relative mt-2 rounded-md bg-muted p-2 pr-8">
          <pre
            className="max-h-48 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-muted-foreground"
            data-testid="error-raw"
          >
            {error.raw}
          </pre>
          <CopyButton text={error.raw} label="Copy error details" className="absolute right-1 top-1 size-6 [&_svg]:size-3.5" />
        </div>
      )}
    </div>
  );
}
