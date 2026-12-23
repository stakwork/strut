import { useEffect, useMemo, useState } from "react";
import { ExternalLink, FileText } from "lucide-react";
import { artifactKind, runFileBlob, useHost } from "@strut/kit";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { errorText } from "../lib/format";
import { pngSource } from "../lib/png";
import { dataUrl, relPath as rel, useRunFile, type RunFile } from "../lib/run-file";
import { DocumentView } from "./DocumentView";
import { WalkthroughPlayer } from "./WalkthroughPlayer";
import { ZoomImage, type ImageNavigation } from "./ZoomImage";

export type { RunFile } from "../lib/run-file";

export interface ArtifactViewProps {
  /** The run whose file to show — read through `run/files` (the importing app's grant). */
  workflow: string;
  runId: string;
  /** The file: relative to the run's files, or the served path a step's output names (`/artifacts/<runId>/…`, `/jobs/<job>/files/…`). */
  path: string;
  /** Human-readable title for the artifact (e.g. shown in an expanded image modal). */
  title?: string;
  /** Optional previous/next navigation when viewing one image in a multi-image gallery. */
  navigation?: ImageNavigation;
  /** Draw this file instead of reading it. */
  file?: RunFile;
  className?: string;
}

/** A blob URL for media the browser plays (the document's CSP allows `blob:`). */
function useBlobUrl(f: RunFile | null | undefined): string | null {
  const url = useMemo(() => (f?.base64 && !f.truncated ? URL.createObjectURL(runFileBlob(f)) : null), [f]);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  return url;
}

/**
 * A file a run produced, rendered: markdown, an HTML page and text through
 * DocumentView (an HTML page drawn from its safe elements — nothing of it
 * runs), an image, a video or a sound to play, a walkthrough
 * (`browser/walkthrough`'s manifest) played by WalkthroughPlayer. The page
 * cannot fetch a server's URL, so the bytes come through `run/files`; a
 * PDF — which the document may not frame — opens in strut instead.
 */
export function ArtifactView({ workflow, runId, path, title, navigation, file: given, className }: ArtifactViewProps) {
  const q = useRunFile(workflow, runId, rel(path), given);
  const kind = artifactKind(path);
  const f = q.data;
  // While stepping between gallery images, keep the last loaded image mounted
  // (dimmed) until the next arrives so ZoomImage's modal and keyboard focus stay intact.
  const [held, setHeld] = useState<RunFile | null>(null);
  useEffect(() => {
    if (kind !== "image") setHeld(null);
    else if (f) setHeld(f);
  }, [kind, f]);
  const loadingHeld = kind === "image" && f === undefined && !q.isError && held !== null;
  const shown = loadingHeld ? held : f;
  // A failed read AGAIN (a recording the player re-reads) keeps what was read.
  if (shown === undefined) {
    if (q.isError) return <p className={cn("text-sm text-warning", className)}>{errorText(q.error)}</p>;
    return <Skeleton className={cn("h-48 w-full", className)} />;
  }
  if (!shown) return <p className={cn("text-sm text-muted-foreground", className)}>No file {rel(path)} in run {runId}.</p>;
  return (
    <div className={cn("flex flex-col gap-2 text-sm", className)} data-testid="artifact-view" data-kind={kind ?? "file"}>
      <Body kind={kind} file={shown} given={given} workflow={workflow} runId={runId} path={path} title={title} navigation={navigation} loading={loadingHeld} />
      {shown.truncated && <p className="text-xs text-muted-foreground">Cut at {Math.round(shown.bytes / 1024)} KB — the rest is in strut.</p>}
    </div>
  );
}

function Body({
  kind,
  file,
  given,
  workflow,
  runId,
  path,
  title,
  navigation,
  loading,
}: {
  kind: ReturnType<typeof artifactKind>;
  file: RunFile;
  given?: RunFile;
  workflow: string;
  runId: string;
  path: string;
  title?: string;
  navigation?: ImageNavigation;
  loading?: boolean;
}) {
  const blob = useBlobUrl(kind === "video" || kind === "audio" ? file : null);
  const source = useMemo(() => (kind === "image" && file.base64 ? pngSource(file.base64) : undefined), [kind, file]);
  switch (kind) {
    case "markdown":
    case "html":
      return <DocumentView file={file} kind={kind} />;
    case "image":
      return <ZoomImage src={dataUrl(file)} alt={title || rel(path)} title={title} source={source} navigation={navigation} loading={loading} />;
    case "video":
      return blob ? <video src={blob} controls className="max-h-[70vh] w-full rounded-md border" /> : null;
    case "audio":
      return blob ? <audio src={blob} controls className="w-full" /> : null;
    case "walkthrough":
      // The player reads the same manifest (one query, already read) and reads it again while it records — unless it was handed in.
      return <WalkthroughPlayer workflow={workflow} runId={runId} path={path} file={given} />;
    case "pdf":
      return <OpenInStrut workflow={workflow} runId={runId} path={path} what="A PDF" />;
    default:
      return file.text !== undefined ? (
        <DocumentView file={file} kind="text" />
      ) : (
        <OpenInStrut workflow={workflow} runId={runId} path={path} what={`A ${file.mediaType} file`} />
      );
  }
}

/** A file the document may not frame or play: a link that asks the host to open the run in strut. */
function OpenInStrut({ workflow, runId, path, what }: { workflow: string; runId: string; path: string; what: string }) {
  const host = useHost();
  return (
    <div className="flex items-center gap-3 rounded-md border border-dashed p-3 text-muted-foreground">
      <FileText className="size-5 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {what}: <span className="font-mono">{rel(path)}</span>
      </span>
      <Button variant="outline" size="sm" onClick={() => void host.openLink(`?wf=${encodeURIComponent(workflow)}&run=${encodeURIComponent(runId)}`)}>
        <ExternalLink />
        Open in strut
      </Button>
    </div>
  );
}
