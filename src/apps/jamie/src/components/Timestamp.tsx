// Subtle relative timestamps, day dividers, and 15-minute gap headers with
// exact date/time + sender hover tooltips. Uses the kit's Radix Tooltip.
import type { MouseEventHandler } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface TimestampProps {
  /** ISO timestamp string for the semantic `<time dateTime>`. */
  at: string;
  /** Visible relative text (e.g. "4m ago", "1h", "Dec 14"). */
  label: string;
  /** Primary tooltip line: exact local date and time. */
  exact: string;
  /** Secondary tooltip line: long relative age, sender, or duration. */
  sub?: string;
  /** Optional suffix shown beside `label` (e.g. duration on wider screens). */
  suffix?: string;
  /** Hide the suffix on narrow screens so tight headers keep title space. */
  suffixClassName?: string;
  side?: "top" | "bottom" | "left" | "right";
  className?: string;
  testId?: string;
  onClick?: MouseEventHandler<HTMLElement>;
}

/** A quiet relative timestamp with an exact date/time tooltip on hover. */
export function Timestamp({
  at,
  label,
  exact,
  sub,
  suffix,
  suffixClassName,
  side = "top",
  className,
  testId,
  onClick,
}: TimestampProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time
          dateTime={at}
          data-testid={testId}
          onClick={onClick}
          className={cn(
            "inline-flex shrink-0 items-center tabular-nums text-[11px] leading-none text-muted-foreground/70 transition-colors hover:text-foreground",
            className,
          )}
        >
          <span>{label}</span>
          {suffix && <span className={cn("whitespace-pre", suffixClassName)}> · {suffix}</span>}
        </time>
      </TooltipTrigger>
      <TooltipContent side={side} sideOffset={6} className="tabular-nums">
        <div className="flex flex-col gap-0.5 text-left">
          <span className="font-medium leading-snug">{exact}</span>
          {sub && <span className="text-[11px] leading-snug opacity-75">{sub}</span>}
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

/** Subtle horizontal hairline divider separating calendar days in a thread
 *  (no pill/circle border around the label). */
export function DayDivider({ at, label, exact, sub }: { at: string; label: string; exact: string; sub?: string }) {
  return (
    <div className="my-1.5 flex items-center gap-3 select-none" data-testid="day-divider">
      <div className="h-px flex-1 bg-border/60" aria-hidden />
      <Timestamp
        at={at}
        label={label}
        exact={exact}
        {...(sub ? { sub } : {})}
        className="font-medium text-muted-foreground/70 hover:text-foreground"
      />
      <div className="h-px flex-1 bg-border/60" aria-hidden />
    </div>
  );
}

/** Centered quiet time-gap header shown when consecutive messages on the same
 *  day are separated by at least 15 minutes. */
export function GapHeader({ at, label, exact, sub }: { at: string; label: string; exact: string; sub?: string }) {
  return (
    <div className="mt-1 flex justify-center select-none" data-testid="gap-header">
      <Timestamp
        at={at}
        label={label}
        exact={exact}
        {...(sub ? { sub } : {})}
        className="text-muted-foreground/70 hover:text-foreground"
      />
    </div>
  );
}
