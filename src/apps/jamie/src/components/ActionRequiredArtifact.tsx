// An Action Required artifact card a job or turn delivered (`kind: "action_required"`):
// renders strut/views' ActionRequiredCard over either a served file (via `run/files`)
// or inline `content`. Clicking "I completed this step" records completion in app state
// and notifies the job (or conversation) so work can continue.
import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useAppState, useHost, useStrutClient, type ActionRequiredItem } from "@strut/kit";
import { ActionRequiredCard } from "strut/views";
import type { FileRun } from "../lib/artifacts";
import { modelParams, sendRefusal } from "../lib/chat";
import { jobViewQuery, useModelPick } from "../hooks";
import type { ArtifactRef } from "../lib/types";
import { useReadOnly } from "../viewer";
import { Notice, errorText } from "./bits";
import { useJobRun } from "./ArtifactCard";

interface RunFile {
  text?: string;
}

export function ActionRequiredArtifact({
  artifact,
  job,
  path,
  run: given,
  content,
  conversation,
}: {
  artifact: ArtifactRef;
  job?: string;
  path?: string;
  run?: FileRun;
  content?: unknown;
  conversation?: string;
}) {
  const client = useStrutClient();
  const host = useHost();
  const qc = useQueryClient();
  const { sent: model } = useModelPick();
  const readOnly = useReadOnly();
  const isFile = Boolean(path) && content === undefined;
  const found = useJobRun(isFile && !given ? job : undefined, artifact.url);
  const run = given ?? found.data;
  const jobView = useQuery({
    ...jobViewQuery(client, job ?? ""),
    enabled: Boolean(job),
    staleTime: 10_000,
  });
  const file = useQuery({
    queryKey: ["assistant", "action-required", job ?? "", path ?? "", run?.runId ?? ""],
    enabled: isFile && Boolean(run && path),
    staleTime: Infinity,
    queryFn: () => client.run<RunFile | null>("run/files", { workflow: run!.workflow, runId: run!.runId, path: path! }),
  });

  const stateKey = `action-required:${job ?? conversation ?? "inline"}:${path ?? artifact.id}`;
  const [doneIdsRaw, setDoneIds, stateMeta] = useAppState<string[]>(stateKey, []);
  const completedIds = useMemo(
    () => (Array.isArray(doneIdsRaw) ? doneIdsRaw.filter((id): id is string => typeof id === "string") : []),
    [doneIdsRaw],
  );

  if (isFile) {
    if (file.isError) return <Notice tone="error">{errorText(file.error)}</Notice>;
    if (!file.data?.text) {
      return (
        <Notice>
          {file.isPending || !run ? "Reading action required details…" : "This action required card is not on file here."}
        </Notice>
      );
    }
  }

  const payload = content !== undefined ? content : file.data?.text;

  const openUrl = (url: string) => {
    if (url.startsWith("?")) {
      void host.openLink(url);
      return;
    }
    if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    } else {
      void host.openLink(url);
    }
  };

  const complete = async (item: ActionRequiredItem, message: string) => {
    try {
      if (job) {
        await client.run("run/launch", {
          workflow: jobView.data?.workflow ?? "job",
          job,
          input: { prompt: message },
          ...modelParams(model),
          ...(conversation ? { conversation } : {}),
        });
        void qc.invalidateQueries({ queryKey: jobViewQuery(client, job).queryKey });
      } else if (conversation) {
        await client.run("run/launch", {
          workflow: "orchestrator",
          session: conversation,
          input: { prompt: message },
          ...modelParams(model),
        });
      }
      if (!completedIds.includes(item.id)) {
        setDoneIds([...completedIds, item.id]);
        stateMeta.flush();
      }
    } catch (err) {
      const r = sendRefusal(errorText(err));
      throw new Error(r.kind === "busy" ? "The job is still working — try again in a minute." : r.text);
    }
  };

  return (
    <ActionRequiredCard
      data={payload}
      completedIds={completedIds}
      onOpenUrl={openUrl}
      {...(readOnly || (!job && !conversation) ? { disabled: readOnly } : { onComplete: complete })}
    />
  );
}
