// A Requirements card a job delivered (`prd.json`, plans/requirements-card.md):
// strut/views' PrdCard over the job's file as it is now — open, filled in
// with the job's suggestions — whose Go is the job's next turn, the card as
// it stands as its prompt, naming this conversation so that turn's end wakes
// it (as a pull request's Fix does). Nothing is sent before Go.
import { useContext, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { parsePrd, useAppState, useStrutClient, type Prd, type PrdDecision } from "@strut/kit";
import { PrdCard } from "strut/views";
import { threadCardKey, type FileRun } from "../lib/artifacts";
import { modelParams, sendRefusal } from "../lib/chat";
import { artifactAnswered } from "../lib/jobs";
import {
  makeSentPrdRecord,
  newerSentPrdRecord,
  parseSentPrdRecord,
  prdSentStateKey,
  readSentPrd,
  sentPrdCovers,
  writeSentPrd,
  type SentPrdRecord,
} from "../lib/prd-sent";
import { jobViewQuery, useModelPick } from "../hooks";
import type { ArtifactRef } from "../lib/types";
import { useReadOnly } from "../viewer";
import { Notice, errorText } from "./bits";
import { useJobRun } from "./ArtifactCard";
import { ThreadCards } from "./PullRequestCard";

interface RunFile {
  text?: string;
}

export function RequirementsCard({ artifact, job, path, run: given, conversation }: { artifact: ArtifactRef; job: string; path: string; run?: FileRun; conversation?: string }) {
  const client = useStrutClient();
  const qc = useQueryClient();
  const { sent: model } = useModelPick();
  const readOnly = useReadOnly();
  const found = useJobRun(given ? undefined : job, artifact.url);
  const run = given ?? found.data;
  const jobView = useQuery({ ...jobViewQuery(client, job), staleTime: 10_000 });
  const file = useQuery({
    queryKey: ["assistant", "prd", job, path, run?.runId],
    enabled: !!run,
    // A run's file is as it wrote it: a newer version is a newer run's.
    staleTime: Infinity,
    queryFn: () => client.run<RunFile | null>("run/files", { workflow: run!.workflow, runId: run!.runId, path }),
  });
  // Persist "Go pressed" in both browser storage (instant across chat switches
  // even before `run/launch` settles or `job/get` refreshes) and `app/state`
  // (persists across reloads so re-delivered unfinished cards stay Sent).
  const [localSent, setLocalSent] = useState<SentPrdRecord | null>(() => readSentPrd(job, path));
  const [stateSent, setStateSent, stateMeta] = useAppState<SentPrdRecord | null>(prdSentStateKey(job, path), null);
  const sentRecord = newerSentPrdRecord(localSent, parseSentPrdRecord(stateSent));

  // Its version: how many of the thread's turns the job delivered it in.
  const cards = useContext(ThreadCards);
  const key = threadCardKey(artifact);
  const version = (key && cards.get(key)?.count) || 1;
  const parsedPrd = useMemo(() => {
    if (!file.data?.text) return null;
    const r = parsePrd(file.data.text);
    return r.ok ? r.prd : null;
  }, [file.data?.text]);

  const answeredByServer = artifactAnswered(jobView.data, artifact.url, run?.runId);
  const answeredByRecord = sentPrdCovers(parsedPrd, version, run?.runId, sentRecord);
  const answered = answeredByServer || answeredByRecord;

  if (file.isError) return <Notice tone="error">{errorText(file.error)}</Notice>;
  if (jobView.isError && !answered) {
    return (
      <Notice tone="error">
        <span>Could not check whether this requirements card was sent ({errorText(jobView.error)}).</span>{" "}
        <button type="button" onClick={() => void jobView.refetch()} className="font-medium underline hover:no-underline">
          Retry
        </button>
      </Notice>
    );
  }
  if (!file.data?.text || (jobView.isPending && !answered)) {
    return <Notice>{file.isPending || jobView.isPending || !run ? "Reading the requirements…" : "This requirements card is not on file here."}</Notice>;
  }
  const go = async (message: string) => {
    const prevLocal = readSentPrd(job, path);
    const nextRecord = parsedPrd ? makeSentPrdRecord(parsedPrd, version, run?.runId) : null;
    // Write to browser storage immediately so leaving and returning before
    // `run/launch` finishes still shows the card as Sent.
    if (nextRecord) writeSentPrd(job, path, nextRecord);
    try {
      await client.run("run/launch", {
        workflow: jobView.data?.workflow ?? "job",
        job,
        input: { prompt: message },
        // On the viewer's model, as their message would be.
        ...modelParams(model),
        // Its end wakes this conversation (plans/jamie-app.md §2.2).
        ...(conversation ? { conversation } : {}),
      });
      if (nextRecord) {
        setLocalSent(nextRecord);
        setStateSent(nextRecord);
        stateMeta.flush();
      }
      void qc.invalidateQueries({ queryKey: jobViewQuery(client, job).queryKey });
    } catch (err) {
      if (nextRecord) writeSentPrd(job, path, prevLocal);
      const r = sendRefusal(errorText(err));
      throw new Error(r.kind === "busy" ? "The job is still working — try again in a minute." : r.text);
    }
  };
  const analyzeOption = async ({ prd, decision, option }: { prd: Prd; decision: PrdDecision; option: string }) => {
    const existing = decision.options
      .map((o) => `- ${o.text}${o.pros.length ? ` | pros: ${o.pros.join("; ")}` : ""}${o.cons.length ? ` | cons: ${o.cons.join("; ")}` : ""}`)
      .join("\n");
    const { runId } = await client.run<{ runId: string }>("run/launch", {
      workflow: "prd-choice-points",
      input: {
        title: prd.title,
        why: prd.why,
        question: decision.question,
        choice: option,
        existing,
      },
    });
    const done = await client.run<{ status: string; output?: { pros?: unknown; cons?: unknown; short?: unknown }; error?: { message?: string } }>("run/get", {
      workflow: "prd-choice-points",
      runId,
      wait: 30_000,
    });
    if (done.status !== "success" || !done.output) {
      throw new Error(done.error?.message || "Could not generate pros and cons");
    }
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : []);
    const short = typeof done.output.short === "string" && done.output.short.trim() ? done.output.short.trim() : undefined;
    return {
      pros: strings(done.output.pros),
      cons: strings(done.output.cons),
      ...(short ? { short } : {}),
    };
  };
  // A newer version is a new card: what was changed on the last one is gone with it.
  return <PrdCard key={version} prd={file.data.text} version={version} answered={answered} {...(readOnly ? {} : { onGo: go, onAnalyzeOption: analyzeOption })} />;
}
