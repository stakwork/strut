// An Action Required card (kind `action_required`): compact list of
// human-required steps that stopped a job or initiative (enabling a recurring
// automation, approving an admin action, merging a PR).
//
// Follows Minimal Proposal Cards, Completed Task Text Treatment, and Never Show
// Raw JSON by Default:
// - Compact by default with `why` and key-value `details` hidden behind a
//   per-row "Details" toggle (never raw JSON by default).
// - Calm amber accent for pending items, emerald check + muted text (never
//   strikethrough) when done, never red for non-errors.
// - Direct action buttons to open the target screen in a new tab or tell Jamie
//   "I completed this step".
import { useState, type MouseEvent } from "react";
import {
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  ExternalLink,
  Hand,
  Loader2,
} from "lucide-react";
import {
  actionRequiredCompletedMessage,
  actionRequiredPendingCount,
  parseActionRequired,
  type ActionRequiredDetail,
  type ActionRequiredItem,
} from "@strut/kit";
import { cn } from "@/lib/utils";
import { errorText } from "../lib/format";

export interface ActionRequiredCardProps {
  /** JSON string or parsed ActionRequired payload. */
  data: unknown;
  /** Externally tracked completed action IDs (e.g. persisted by host). */
  completedIds?: ReadonlySet<string> | readonly string[];
  /** Open an action's target URL (defaults to opening in a new tab). */
  onOpenUrl?: (url: string, item: ActionRequiredItem) => void;
  /** Called when the person clicks "I completed this step". Resolves once sent. */
  onComplete?: (item: ActionRequiredItem, message: string) => Promise<unknown> | unknown;
  /** Disable completion buttons (e.g. read-only viewer or busy thread). */
  disabled?: boolean;
  /** Start expanded (default: true when any action is pending, false when all done). */
  defaultOpen?: boolean;
  className?: string;
}

function CopyValueButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(value).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    }
  };
  return (
    <button
      type="button"
      onClick={copy}
      title={`Copy ${label}`}
      aria-label={`Copy ${label}`}
      className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {copied ? <Check className="size-3 text-emerald-600 dark:text-emerald-400" /> : <Copy className="size-3" />}
    </button>
  );
}

function DetailRow({ detail }: { detail: ActionRequiredDetail }) {
  return (
    <div className="flex items-start justify-between gap-2 py-1 text-xs">
      <span className="shrink-0 text-muted-foreground">{detail.label}</span>
      <div className="flex min-w-0 items-center gap-1 text-right">
        <span className="break-all font-mono text-[11px] text-foreground">{detail.value}</span>
        {detail.copyable !== false && <CopyValueButton value={detail.value} label={detail.label} />}
      </div>
    </div>
  );
}

function ActionRow({
  item,
  done,
  disabled,
  onOpenUrl,
  onComplete,
}: {
  item: ActionRequiredItem;
  done: boolean;
  disabled?: boolean;
  onOpenUrl?: (url: string, item: ActionRequiredItem) => void;
  onComplete?: (item: ActionRequiredItem, message: string) => Promise<unknown> | unknown;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const hasDetails = Boolean(item.why || (item.details && item.details.length > 0) || item.canvas_ref);

  const handleOpen = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!item.action_url || !onOpenUrl) return;
    e.preventDefault();
    onOpenUrl(item.action_url, item);
  };

  const handleComplete = async () => {
    if (!onComplete || submitting || done || disabled) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onComplete(item, actionRequiredCompletedMessage(item));
    } catch (err) {
      setSubmitError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <li
      className="px-3 py-2.5"
      data-testid={`action-required-item-${item.id}`}
      data-status={done ? "done" : "pending"}
    >
      <div className="flex items-start gap-2">
        {done ? (
          <CheckCircle2
            className="mt-0.5 size-4 shrink-0 text-emerald-600 dark:text-emerald-400"
            aria-label="Completed"
          />
        ) : (
          <Clock
            className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
            aria-label="Pending"
          />
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn(
                "text-sm leading-snug",
                done ? "text-muted-foreground" : "font-medium text-foreground",
              )}
            >
              {item.title}
            </span>
            {item.feature_name && (
              <span className="inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                {item.feature_name}
              </span>
            )}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {item.action_url && (
              <a
                href={item.action_url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={handleOpen}
                data-testid={`action-required-open-${item.id}`}
                className={cn(
                  "inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors",
                  done
                    ? "border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
                    : "border-amber-500/30 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 dark:text-amber-200",
                )}
              >
                <span>{item.action_label || "Open"}</span>
                <ExternalLink className="size-3 shrink-0" />
              </a>
            )}

            {!done && onComplete && (
              <button
                type="button"
                disabled={disabled || submitting}
                onClick={() => void handleComplete()}
                data-testid={`action-required-complete-${item.id}`}
                className="inline-flex items-center gap-1 rounded-md border bg-background px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted disabled:cursor-default disabled:opacity-50"
              >
                {submitting ? (
                  <Loader2 className="size-3 shrink-0 animate-spin" />
                ) : (
                  <Check className="size-3 shrink-0" />
                )}
                <span>{submitting ? "Sending…" : "I completed this step"}</span>
              </button>
            )}

            {hasDetails && (
              <button
                type="button"
                aria-expanded={detailsOpen}
                onClick={() => setDetailsOpen((v) => !v)}
                data-testid={`action-required-details-toggle-${item.id}`}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                {detailsOpen ? (
                  <ChevronDown className="size-3 shrink-0" />
                ) : (
                  <ChevronRight className="size-3 shrink-0" />
                )}
                <span>{detailsOpen ? "Hide details" : "Details"}</span>
              </button>
            )}
          </div>

          {submitError && (
            <p className="mt-1.5 text-xs text-destructive" role="alert">
              {submitError}
            </p>
          )}

          {detailsOpen && hasDetails && (
            <div
              className="mt-2 rounded-md border bg-muted/40 px-2.5 py-2"
              data-testid={`action-required-details-${item.id}`}
            >
              {item.why && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {item.why}
                </p>
              )}

              {item.details && item.details.length > 0 && (
                <div className={cn("divide-y divide-border/60", item.why && "mt-2 border-t pt-1.5")}>
                  {item.details.map((detail, idx) => (
                    <DetailRow key={`${detail.label}-${idx}`} detail={detail} />
                  ))}
                </div>
              )}

              {item.canvas_ref && (
                <div className="mt-1.5 border-t border-border/60 pt-1.5 text-[11px] text-muted-foreground">
                  Canvas ref: <span className="font-mono text-foreground">{item.canvas_ref}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

export function ActionRequiredCard({
  data,
  completedIds,
  onOpenUrl,
  onComplete,
  disabled,
  defaultOpen,
  className,
}: ActionRequiredCardProps) {
  const parsed = parseActionRequired(data);
  const [localDone, setLocalDone] = useState<Set<string>>(() => new Set());

  const mergedDone = new Set<string>(localDone);
  if (completedIds) {
    for (const id of completedIds) mergedDone.add(id);
  }

  const pendingCount = parsed.ok ? actionRequiredPendingCount(parsed.data, mergedDone) : 0;
  const [open, setOpen] = useState(() => defaultOpen ?? pendingCount > 0);

  if (!parsed.ok) {
    return (
      <div
        className={cn("rounded-lg border bg-card px-3 py-2 text-xs text-muted-foreground", className)}
        data-testid="action-required-invalid"
      >
        Action required details could not be displayed.
      </div>
    );
  }

  const card = parsed.data;
  const allDone = pendingCount === 0;
  // Avoid repeating the exact same title in both header and a single action row.
  const singleTitleMatch =
    card.actions.length === 1 &&
    card.actions[0]!.title.trim().toLowerCase() === card.title.trim().toLowerCase();
  const headerTitle = singleTitleMatch ? "Action required" : card.title;

  const badgeText = allDone
    ? "Done"
    : card.actions.length === 1
      ? "Action required"
      : `${pendingCount} of ${card.actions.length} pending`;

  const handleComplete = onComplete
    ? async (item: ActionRequiredItem, message: string) => {
        await onComplete(item, message);
        setLocalDone((prev) => {
          const next = new Set(prev);
          next.add(item.id);
          return next;
        });
      }
    : undefined;

  return (
    <div
      className={cn("rounded-lg border bg-card text-card-foreground", className)}
      data-testid="action-required-card"
      data-pending={pendingCount}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          data-testid="action-required-toggle"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {open ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {allDone ? (
            <CheckCircle2 className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
          ) : (
            <Hand className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
          )}
          <span className="truncate text-sm font-medium">{headerTitle}</span>
        </button>

        <span
          className={cn(
            "shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium",
            allDone
              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
              : "bg-amber-500/10 text-amber-700 dark:text-amber-300",
          )}
          data-testid="action-required-badge"
        >
          {badgeText}
        </span>
      </div>

      {open && (
        <div className="border-t">
          {card.summary && card.summary.trim().toLowerCase() !== headerTitle.trim().toLowerCase() && (
            <p className="border-b bg-muted/20 px-3 py-1.5 text-xs text-muted-foreground">
              {card.summary}
            </p>
          )}
          <ul className="divide-y">
            {card.actions.map((item) => {
              const isDone = item.status === "done" || mergedDone.has(item.id);
              return (
                <ActionRow
                  key={item.id}
                  item={item}
                  done={isDone}
                  disabled={disabled}
                  onOpenUrl={onOpenUrl}
                  onComplete={handleComplete}
                />
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}
