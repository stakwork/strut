// A job's claims (plans/job-claims.md §7): what the work must deliver and
// whether it does — each claim's status, its latest verdict, its checks and
// how each did, and its latest evidence drawn in place: a screenshot, a
// recording to scrub, any other file or page a link. Refuted ones come
// first. Verify runs every check on the job's newest turn (`job/verify`,
// detached: the verdicts arrive on `job/updates`). Checks run on their own;
// a person says what they saw in the chat, not here.
import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Loader2, ShieldCheck } from "lucide-react";
import { useHost, useJobUpdates, useRunFileUrl, useStrutClient } from "@strut/kit";
import { WalkthroughPlayer } from "strut/views";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { checkWords, sortClaims } from "../lib/jobs";
import { evidenceOf, type FileRun } from "../lib/artifacts";
import type { LedgerClaim } from "../lib/types";
import { Notice, OpenInJamie, errorText } from "./bits";
import { useOpenInJamie } from "../viewer";

export const PILL: Record<LedgerClaim["status"], string> = {
  supported: "bg-emerald-500/10 text-emerald-700 ring-emerald-500/20 dark:text-emerald-300",
  refuted: "bg-amber-500/10 text-amber-700 ring-amber-500/20 dark:text-amber-300",
  stale: "bg-amber-500/10 text-amber-700 ring-amber-500/20 dark:text-amber-300",
  unknown: "bg-muted text-muted-foreground ring-border",
};

const HINT: Record<LedgerClaim["status"], string> = {
  supported: "The newest verdict, on the newest turn, supports it.",
  refuted: "A verdict on the newest turn refutes it.",
  stale: "The verdict is about an earlier turn: verify to check the newest one.",
  unknown: "Never verified.",
};

/** `run`: the job's newest turn — its files are the job's, where the evidence is read. */
export function ClaimsPanel({ job, claims, run }: { job: string; claims: LedgerClaim[]; run: FileRun }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const openInJamie = useOpenInJamie();
  const [verifying, setVerifying] = useState<string | null>(null);
  const [note, setNote] = useState<{ tone: "muted" | "error"; text: string } | null>(null);
  const { updates } = useJobUpdates(job, { enabled: verifying !== null });
  const reread = () => qc.invalidateQueries({ queryKey: ["assistant", "job-view", job] });

  // A detached verify ends with `verify` done after it began.
  useEffect(() => {
    if (!verifying) return;
    if (updates.some((u) => u.kind === "verify" && u.state === "done" && u.at >= verifying)) {
      setVerifying(null);
      setNote({ tone: "muted", text: "Verified." });
      void reread();
    }
  }, [updates, verifying]);

  const verify = async () => {
    setNote(null);
    try {
      setVerifying(new Date().toISOString());
      await client.run("job/verify", { job, detach: true });
    } catch (err) {
      setVerifying(null);
      setNote({ tone: "error", text: errorText(err) });
    }
  };

  const verdicts = verifying ? updates.filter((u) => u.kind === "evidence" && u.at >= verifying) : [];
  return (
    <div className="rounded-md border" data-testid="claims-panel">
      <div className="flex items-center gap-2 border-b px-3 py-2">
        <ShieldCheck className="size-3.5 text-muted-foreground" />
        <span className="flex-1 text-sm font-medium">What it must do</span>
        {openInJamie ? (
          <OpenInJamie onOpen={openInJamie} />
        ) : (
          <Button size="sm" variant="outline" className="h-7" disabled={verifying !== null} onClick={() => void verify()}>
            {verifying ? <Loader2 className="animate-spin" /> : null}
            {verifying ? `Verifying${verdicts.length ? ` · ${verdicts.length}` : ""}…` : "Verify"}
          </Button>
        )}
      </div>
      <ul className="divide-y">
        {sortClaims(claims).map((c) => (
          <li key={c.id} className="space-y-1 px-3 py-2">
            <div className="flex items-start gap-2">
              <span className="min-w-0 flex-1 text-sm">{c.text}</span>
              <span title={HINT[c.status]} className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ring-1 ring-inset", PILL[c.status])}>
                {c.status}
              </span>
            </div>
            {c.latest?.content && <p className="text-xs text-muted-foreground">{c.latest.content}</p>}
            <EvidenceView locator={c.latest?.locator} run={run} />
            {c.checks.length > 0 && (
              <p className="text-xs text-muted-foreground">
                {c.checks.map((k) => [k.name, checkWords(k.lastVerify)].filter(Boolean).join(": ")).join(" · ")}
              </p>
            )}
          </li>
        ))}
      </ul>
      {note && <Notice tone={note.tone}>{note.text}</Notice>}
    </div>
  );
}

/** A claim's latest evidence, drawn: a screenshot small, a recording to scrub, anything else a link. */
function EvidenceView({ locator, run }: { locator: { url?: string; file?: string } | undefined; run: FileRun }) {
  const host = useHost();
  const ev = evidenceOf(locator);
  if (!ev) return null;
  if (ev.show === "walkthrough") return <WalkthroughPlayer mode="compact" workflow={run.workflow} runId={run.runId} path={ev.path} />;
  if (ev.show === "image") return <EvidenceShot run={run} path={ev.path} href={ev.href} />;
  return (
    <button type="button" onClick={() => void host.openLink(ev.href)} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline">
      <ExternalLink className="size-3" />
      The evidence
    </button>
  );
}

/** A screenshot, small; a click opens it beside the chat. */
function EvidenceShot({ run, path, href }: { run: FileRun; path: string; href: string }) {
  const host = useHost();
  const image = useRunFileUrl(run.workflow, run.runId, path);
  if (!image.url) return null;
  return (
    <button type="button" onClick={() => void host.openLink(href)} title="Open beside the chat" className="block cursor-pointer rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
      <img src={image.url} alt="The evidence" className="max-h-40 max-w-full rounded-md border bg-muted/40 object-contain" />
    </button>
  );
}

