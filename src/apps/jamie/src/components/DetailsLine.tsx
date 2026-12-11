import { useHost } from "@strut/kit";
import { cn } from "@/lib/utils";
import { cacheCountdown, detailParts, toolCalls } from "../lib/chat";
import type { TurnDetails } from "../lib/types";
import { useClock } from "../hooks";
import { CopyButton } from "./bits";

/** A run's details, one muted line: time · model · effort · duration ·
 *  tokens · cost · tool calls (by tool on hover) — under a turn, and inside
 *  a job card for the job's own run. Given `text` a copy of the whole reply,
 *  and on the right, given `cacheExpiresAt`, what is left of the
 *  conversation's prompt cache. */
export function DetailsLine({ details, text, cacheExpiresAt, className }: { details: TurnDetails; text?: string; cacheExpiresAt?: string; className?: string }) {
  const { timeZone } = useHost();
  const tools = toolCalls(details.tools);
  return (
    <div className={cn("flex items-baseline gap-2 px-1 text-[11px] tabular-nums text-muted-foreground", className)}>
      <p className="min-w-0" data-testid="turn-details" title={details.startedAt}>
        {detailParts(details, timeZone).join(" · ")}
        {tools && (
          <>
            {" · "}
            <span title={tools.byTool} className="cursor-help underline decoration-dotted underline-offset-2">
              {tools.label}
            </span>
          </>
        )}
      </p>
      {text && <CopyButton text={text} label="Copy reply" className="-my-1 size-5 self-center [&_svg]:size-3" />}
      {cacheExpiresAt && <CacheCountdown expiresAt={cacheExpiresAt} />}
    </div>
  );
}

/** What is left of the conversation's prompt cache, counting down to
 *  "Cache expired", from when its effort may be chosen again. */
function CacheCountdown({ expiresAt }: { expiresAt: string }) {
  const now = useClock(expiresAt);
  return (
    <span
      className="ml-auto shrink-0 opacity-70"
      data-testid="cache-countdown"
      title={`The prompt cache runs out at ${new Date(expiresAt).toLocaleTimeString()}; after that the effort can be changed.`}
    >
      {cacheCountdown(expiresAt, now)}
    </span>
  );
}
