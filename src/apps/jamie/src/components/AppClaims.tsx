// An app's claims — its journeys (plans/journey-claims.md): each journey's
// claim, its status on the live version, the newest play's verdict, and
// that play's walkthrough, played in place. Read with `app/claims`; nothing
// is played here (Jamie runs the tests).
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

/** One journey's claim, as `app/claims` answers it. */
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

interface AppClaimsView {
  app: string;
  version?: string;
  journeys: JourneyClaim[];
}

const HINT: Record<Status, string> = {
  supported: "Its newest run, on the live version, passed.",
  refuted: "Its newest run, on the live version, failed.",
  stale: "Its newest run was on an earlier version.",
  unknown: "Never run.",
};

const RANK: Record<Status, number> = { refuted: 0, unknown: 1, stale: 2, supported: 3 };

export function AppClaims({ app }: { app: string }) {
  const client = useStrutClient();
  const q = useQuery({
    queryKey: ["assistant", "app-claims", app],
    staleTime: 10_000,
    queryFn: () => client.run<AppClaimsView>("app/claims", { name: app }),
  });
  if (q.isPending) return <p className="text-xs text-muted-foreground">Reading…</p>;
  if (q.isError) return <Notice tone="error">{errorText(q.error)}</Notice>;
  const rows = [...q.data.journeys].sort((a, b) => RANK[a.status] - RANK[b.status] || a.journey.localeCompare(b.journey));
  if (!rows.length) return <Notice tone="muted">This app has no journeys.</Notice>;
  return (
    <ul className="divide-y rounded-md border" data-testid="app-claims">
      {rows.map((r) => (
        <li key={r.id ?? r.journey} className="space-y-1 px-3 py-2">
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1 text-sm">{r.claim}</span>
            <span title={HINT[r.status]} className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1 ring-inset", PILL[r.status])}>
              {r.status}
            </span>
          </div>
          {r.verdict && <p className="text-xs text-muted-foreground">{r.verdict}</p>}
          {r.walkthrough && <Walkthrough url={r.walkthrough} />}
        </li>
      ))}
    </ul>
  );
}

/** A play's walkthrough, played in place through its job's run (Jamie runs
 *  the tests in a job); one played under no job is the check run's file,
 *  which this page may not read: it opens beside the chat. */
function Walkthrough({ url }: { url: string }) {
  const host = useHost();
  const served = servedFile(url);
  const job = served && "job" in served ? served.job : undefined;
  const run = useJobRun(job, url);
  if (served && run.data) return <WalkthroughPlayer mode="compact" workflow={run.data.workflow} runId={run.data.runId} path={served.rel} />;
  if (job && run.isPending) return null;
  return (
    <button
      type="button"
      onClick={() => void host.openLink(artifactLink(url.split(/[?#]/, 1)[0]!))}
      className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
    >
      <ExternalLink className="size-3" />
      The recording
    </button>
  );
}
