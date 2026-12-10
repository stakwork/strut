// An app's claims — its journeys (plans/journey-claims.md): each journey's
// claim, its status on the live version, the newest play's verdict, and
// that play's walkthrough, played in place. Read with `app/claims`; nothing
// is played here (Jamie runs the tests). A node a package keeps — a
// workspace — has the same card (plans/workspace-journey-claims.md), read
// with `journeys/claims`: its status is on the newest code played.
import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink } from "lucide-react";
import { useHost, useStrutClient } from "@strut/kit";
import { WalkthroughPlayer } from "strut/views";
import { cn } from "@/lib/utils";
import { artifactLink, servedFile } from "../lib/artifacts";
import { useJobRun } from "./ArtifactCard";
import { PILL } from "./ClaimsPanel";
import { Notice, errorText } from "./bits";

type Status = "supported" | "refuted" | "stale" | "unknown";

/** One journey's claim, as `app/claims` and `journeys/claims` answer it. */
interface JourneyClaim {
  journey: string;
  claim: string;
  id?: string;
  status: Status;
  verdict?: string;
  walkthrough?: string;
  at?: string;
  asserted?: true;
}

interface ClaimsView {
  journeys: JourneyClaim[];
}

const HINT: Record<Status, string> = {
  supported: "Its newest run, on the live version, passed.",
  refuted: "Its newest run, on the live version, failed.",
  stale: "Its newest run was on an earlier version.",
  unknown: "Never run.",
};

/** A node's: its code is whatever was played last. */
const NODE_HINT: Record<Status, string> = {
  supported: "Its newest run, on the newest code run, passed.",
  refuted: "Its newest run, on the newest code run, failed.",
  stale: "A later run was on newer code.",
  unknown: "Never run.",
};

const RANK: Record<Status, number> = { refuted: 0, unknown: 1, stale: 2, supported: 3 };

/** An app's claims (`app`), or a node's (`node`: `Workspace/stadeum`). */
export function AppClaims(of: { app: string } | { node: string }) {
  const client = useStrutClient();
  const node = "node" in of ? of.node : undefined;
  const q = useQuery({
    queryKey: ["assistant", "app-claims", node ? `node:${node}` : (of as { app: string }).app],
    staleTime: 10_000,
    queryFn: () => {
      if (!node) return client.run<ClaimsView>("app/claims", { name: (of as { app: string }).app });
      const at = node.indexOf("/");
      return client.run<ClaimsView>("journeys/claims", { type: node.slice(0, at), name: node.slice(at + 1) });
    },
  });
  if (q.isPending) return <p className="text-xs text-muted-foreground">Reading…</p>;
  if (q.isError) return <Notice tone="error">{errorText(q.error)}</Notice>;
  const rows = [...q.data.journeys].sort((a, b) => RANK[a.status] - RANK[b.status] || a.journey.localeCompare(b.journey));
  if (!rows.length) return <Notice tone="muted">{node ? "No journeys have run here yet." : "This app has no journeys."}</Notice>;
  const hint = node ? NODE_HINT : HINT;
  return (
    <ul className="divide-y rounded-md border" data-testid="app-claims">
      {rows.map((r) => (
        <li key={r.id ?? r.journey} className="px-3 py-2">
          <JourneyRow row={r} hint={hint[r.status]} />
        </li>
      ))}
    </ul>
  );
}

/** A journey's claim, its status and verdict, and its walkthrough: the
 *  player draws the claim itself, so a phone's recording has it beside the
 *  frame rather than above. */
function JourneyRow({ row: r, hint }: { row: JourneyClaim; hint: string }) {
  const head = (
    <div className="space-y-1">
      <div className="flex items-start gap-2">
        <span className="min-w-0 flex-1 text-sm"><span className="mr-1.5 rounded bg-muted px-1.5 py-0.5 align-middle text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Claim</span>{r.claim}</span>
        <span title={hint} className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1 ring-inset", PILL[r.status])}>
          {r.status}
        </span>
      </div>
      {r.verdict && <p className="text-xs text-muted-foreground">{r.verdict}</p>}
    </div>
  );
  return r.walkthrough ? <Walkthrough url={r.walkthrough} head={head} /> : head;
}

/** A play's walkthrough, played in place through its job's run (Jamie runs
 *  the tests in a job); one played under no job is the check run's file,
 *  which this page may not read: it opens beside the chat. */
function Walkthrough({ url, head }: { url: string; head: ReactNode }) {
  const host = useHost();
  const served = servedFile(url);
  const job = served && "job" in served ? served.job : undefined;
  const run = useJobRun(job, url);
  if (served && run.data) return <WalkthroughPlayer mode="compact" workflow={run.data.workflow} runId={run.data.runId} path={served.rel} head={head} />;
  if (job && run.isPending) return head;
  return (
    <div className="space-y-1">
      {head}
      <button
        type="button"
        onClick={() => void host.openLink(artifactLink(url.split(/[?#]/, 1)[0]!))}
        className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
      >
        <ExternalLink className="size-3" />
        The recording
      </button>
    </div>
  );
}
