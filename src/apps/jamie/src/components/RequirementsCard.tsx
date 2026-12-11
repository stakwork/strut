// A Requirements card a job delivered (`prd.json`, plans/requirements-card.md):
// strut/views' PrdCard over the job's file as it is now — open, filled in
// with the job's suggestions — whose Go is the job's next turn, the card as
// it stands as its prompt, naming this conversation so that turn's end wakes
// it (as a pull request's Fix does). Nothing is sent before Go.
import { useContext } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useStrutClient } from "@strut/kit";
import { PrdCard } from "strut/views";
import { threadCardKey, type FileRun } from "../lib/artifacts";
import { modelParams, sendRefusal } from "../lib/chat";
import { artifactAnswered } from "../lib/jobs";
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
  // Its version: how many of the thread's turns the job delivered it in.
  const cards = useContext(ThreadCards);
  const key = threadCardKey(artifact);
  const version = (key && cards.get(key)?.count) || 1;
  const answered = artifactAnswered(jobView.data, artifact.url, run?.runId);

  if (file.isError) return <Notice tone="error">{errorText(file.error)}</Notice>;
  if (!file.data?.text || jobView.isPending) return <Notice>{file.isPending || jobView.isPending || !run ? "Reading the requirements…" : "This requirements card is not on file here."}</Notice>;
  const go = async (message: string) => {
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
      void qc.invalidateQueries({ queryKey: jobViewQuery(client, job).queryKey });
    } catch (err) {
      const r = sendRefusal(errorText(err));
      throw new Error(r.kind === "busy" ? "The job is still working — try again in a minute." : r.text);
    }
  };
  // A newer version is a new card: what was changed on the last one is gone with it.
  return <PrdCard key={version} prd={file.data.text} version={version} answered={answered} {...(readOnly ? {} : { onGo: go })} />;
}
